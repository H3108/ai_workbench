import type { Database } from "bun:sqlite";
import { openDatabase } from "../operations/database";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Application, Identity } from "./providers/oauth";

export type Provider = "feishu" | "dingtalk" | "cloud";
export type AccountApplication = Application & { provider: Provider; revision: string; subject: string | null; name: string | null };
export type AuthorizationFlow = {
  provider: Provider;
  revision: string;
  purpose: "bind" | "login";
  destination: string;
  expires: number;
};
export const randomToken = () => randomBytes(32).toString("base64url");

export class AccountStore {
  private db: Database;

  constructor(directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = openDatabase(join(directory, "accounts.sqlite"));
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS applications (
        provider TEXT PRIMARY KEY, clientId TEXT NOT NULL, clientSecret TEXT NOT NULL,
        revision TEXT NOT NULL, subject TEXT, name TEXT
      );
      CREATE TABLE IF NOT EXISTS flows (
        state TEXT PRIMARY KEY, verifier TEXT NOT NULL,
        provider TEXT NOT NULL REFERENCES applications(provider) ON DELETE CASCADE,
        revision TEXT NOT NULL, purpose TEXT NOT NULL, destination TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        hash TEXT PRIMARY KEY, provider TEXT NOT NULL REFERENCES applications(provider) ON DELETE CASCADE,
        expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revoked_password_sessions (
        hash TEXT PRIMARY KEY, expires INTEGER NOT NULL
      );
    `);
  }

  getApplication(provider: Provider) {
    return this.db.query<AccountApplication, [Provider]>("SELECT * FROM applications WHERE provider = ?").get(provider);
  }

  saveApplication(provider: Provider, app: Application) {
    this.db.transaction(() => {
      const current = this.getApplication(provider);
      if (current?.clientId === app.clientId && current.clientSecret === app.clientSecret) return;
      if (current?.clientId !== app.clientId) this.removeApplication(provider);
      this.db.query(`
        INSERT INTO applications (provider, clientId, clientSecret, revision) VALUES (?, ?, ?, ?)
        ON CONFLICT(provider) DO UPDATE SET clientSecret = excluded.clientSecret, revision = excluded.revision
      `).run(provider, app.clientId, app.clientSecret, randomToken());
    }).immediate();
  }

  removeApplication(provider: Provider) {
    this.db.query("DELETE FROM applications WHERE provider = ?").run(provider);
  }

  unlink(provider: Provider) {
    this.db.transaction(() => {
      this.db.query("UPDATE applications SET subject = NULL, name = NULL, revision = ? WHERE provider = ?").run(randomToken(), provider);
      this.db.query("DELETE FROM sessions WHERE provider = ?").run(provider);
      this.db.query("DELETE FROM flows WHERE provider = ?").run(provider);
    }).immediate();
  }

  seedLocalCloud() {
    const id = randomToken();
    this.db.query(`
      INSERT INTO applications (provider, clientId, clientSecret, revision, subject, name)
      VALUES ('cloud', ?, '', ?, ?, '本地虚拟云账号')
      ON CONFLICT(provider) DO UPDATE SET subject = applications.clientId, name = excluded.name
    `).run(id, randomToken(), id);
  }

  begin(state: string, verifier: string, flow: AuthorizationFlow, now: number) {
    this.db.query("DELETE FROM flows WHERE expires <= ?").run(now);
    this.db.query("INSERT INTO flows VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      state, verifier, flow.provider, flow.revision, flow.purpose, flow.destination, flow.expires,
    );
  }

  consume(state: string, verifier: string, provider: Provider, now: number) {
    return this.db.query<AuthorizationFlow, [string, string, Provider, number]>(`
      DELETE FROM flows WHERE state = ? AND verifier = ? AND provider = ? AND expires > ?
      RETURNING provider, revision, purpose, destination, expires
    `).get(state, verifier, provider, now);
  }

  cancel(verifier: string) {
    this.db.query("DELETE FROM flows WHERE verifier = ?").run(verifier);
  }

  bind(flow: AuthorizationFlow, identity: Identity) {
    return this.db.query(`
      UPDATE applications SET subject = ?, name = ?
      WHERE provider = ? AND revision = ? AND subject IS NULL
    `).run(identity.subject, identity.name, flow.provider, flow.revision).changes === 1;
  }

  issue(flow: AuthorizationFlow, subject: string, hash: string, now: number, expires: number) {
    this.db.query("DELETE FROM sessions WHERE expires <= ?").run(now);
    return this.db.query(`
      INSERT INTO sessions (hash, provider, expires)
      SELECT ?, provider, ? FROM applications WHERE provider = ? AND revision = ? AND subject = ?
    `).run(hash, expires, flow.provider, flow.revision, subject).changes === 1;
  }

  session(hash: string, now: number) {
    return this.db.query<{ expires: number; provider: Provider; name: string | null }, [string, number]>(`
      SELECT sessions.expires, sessions.provider, applications.name
      FROM sessions JOIN applications ON applications.provider = sessions.provider
      WHERE sessions.hash = ? AND sessions.expires > ?
    `).get(hash, now);
  }

  revoke(hash: string) {
    this.db.query("DELETE FROM sessions WHERE hash = ?").run(hash);
  }

  revokePassword(hash: string, expires: number, now: number) {
    this.db.query("DELETE FROM revoked_password_sessions WHERE expires <= ?").run(now);
    this.db.query("INSERT OR IGNORE INTO revoked_password_sessions (hash, expires) VALUES (?, ?)").run(hash, expires);
  }

  passwordRevoked(hash: string, now: number) {
    return Boolean(this.db.query("SELECT 1 FROM revoked_password_sessions WHERE hash = ? AND expires > ?").get(hash, now));
  }

  close() {
    this.db.close();
  }
}
