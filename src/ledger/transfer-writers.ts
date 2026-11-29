import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";

interface Claim {
	dir: string;
	token: string;
}
const host = createHash("sha256").update(hostname()).digest("hex").slice(0, 16);
const claims = new Set<Claim>();
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;
function remove({ dir, token }: Claim): void {
	try {
		unlinkSync(join(dir, token));
	} catch {
		/* Already gone or cleanup unavailable. */
	}
	try {
		rmdirSync(dir);
	} catch {
		/* A concurrent claimant has a token here. */
	}
}
const onExit = () => {
	for (const c of claims) remove(c);
};

function claimDir(path: string): string {
	let journal: string;
	try {
		if (statSync(path).nlink !== 1) throw new Error("cannot establish one writer for a hard-linked journal");
		journal = realpathSync(path);
	} catch (error) {
		if (code(error) !== "ENOENT") throw error;
		// A new SessionManager has a file name but writes the journal only at its first message.
		journal = join(realpathSync(dirname(path)), basename(path));
	}
	// A valid journal can already fill NAME_MAX. Never append a suffix to its filename.
	const key = createHash("sha256").update(basename(journal)).digest("hex");
	return join(dirname(journal), `.todo-move-writers-${key}`);
}

/** Publish our own unique token *before* listing peers. Contenders can both refuse; they cannot both win.
 * Never unlink a live owner's name to acquire a lock. Dead tokens are unique to the old run, not shared lock names. */
function acquire(dir: string): Claim {
	const claim = { dir, token: `${host}.${process.pid}.${randomUUID()}` };
	try {
		mkdirSync(dir, { mode: 0o700 });
	} catch (error) {
		if (code(error) !== "EEXIST") throw error;
	}
	writeFileSync(join(dir, claim.token), "", { flag: "wx", mode: 0o600 });
	try {
		for (const name of readdirSync(dir)) {
			if (name === claim.token) continue;
			const match = /^([a-f0-9]{16})\.(\d+)\.([a-f0-9-]{36})$/.exec(name);
			if (!match || match[1] !== host) throw new Error("unknown journal writer; transfer refused");
			const pid = Number(match[2]);
			if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("invalid journal writer pid; transfer refused");
			try {
				process.kill(pid, 0);
			} catch (error) {
				if (code(error) === "ESRCH") {
					try {
						unlinkSync(join(dir, name));
					} catch (e) {
						if (code(e) !== "ENOENT") throw e;
					}
					continue;
				}
				throw new Error(`cannot verify journal writer ${pid}; transfer refused`);
			}
			throw new Error(`another live writer (pid ${pid}) owns this session journal; transfer must run in its owning process`);
		}
		return claim;
	} catch (error) {
		remove(claim);
		throw error;
	}
}

/** Per extension instance: two managers of the same file in one pid are not interchangeable either. */
export class TransferWriters {
	private readonly sessions = new Map<string, Claim>();
	claim(session: string, path: string): void {
		const dir = claimDir(path),
			prior = this.sessions.get(session);
		if (prior) {
			if (prior.dir !== dir || !existsSync(join(dir, prior.token)))
				throw new Error("journal writer claim changed; reopen the owning session");
			return;
		}
		const claim = acquire(dir);
		if (!claims.size) process.once("exit", onExit);
		claims.add(claim);
		this.sessions.set(session, claim);
	}
	release(session: string): void {
		const claim = this.sessions.get(session);
		if (!claim) return;
		this.sessions.delete(session);
		remove(claim);
		claims.delete(claim);
		if (!claims.size) process.off("exit", onExit);
	}
}
