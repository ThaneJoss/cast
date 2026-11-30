import { json, MAX_VIEWERS, publicError, rateLimited } from "./http.js";

export class Directory {
  constructor(ctx) {
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS channels (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, viewers INTEGER NOT NULL,
        createdAt INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS channel_expiry ON channels(expires);
      CREATE TABLE IF NOT EXISTS limits (
        bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS limit_expiry ON limits(expires);
    `);
  }

  async fetch(request) {
    try {
      const action = new URL(request.url).pathname;
      const now = Date.now();
      if (action === "/list") {
        this.sql.exec("DELETE FROM channels WHERE expires <= ?", now);
        const channels = this.sql.exec(
          "SELECT id, name, viewers FROM channels ORDER BY createdAt DESC, id"
        ).toArray().map(row => ({ ...row, maxViewers: MAX_VIEWERS }));
        return json({ channels });
      }
      const body = await request.json();
      if (action === "/record") {
        if (body.expires > now) {
          this.sql.exec(
            "INSERT OR REPLACE INTO channels(id,name,viewers,createdAt,expires) VALUES(?,?,?,?,?)",
            body.id, body.name, body.viewers, body.createdAt, body.expires
          );
        } else {
          this.sql.exec("DELETE FROM channels WHERE id = ?", body.id);
        }
      } else if (action === "/limit") {
        this.sql.exec("DELETE FROM limits WHERE expires <= ?", now);
        const { count } = this.sql.exec(
          `INSERT INTO limits(bucket,count,expires) VALUES(?,1,?)
           ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count`,
          body.bucket, now + 60_000
        ).one();
        if (count > body.limit) throw rateLimited();
      } else {
        return json({ code: "NOT_FOUND" }, 404);
      }
      return json({ ok: true });
    } catch (error) {
      return publicError(error);
    }
  }
}
