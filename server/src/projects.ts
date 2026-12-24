import { newApiKey, sha256 } from "./crypto.ts";
import type { Db } from "./db.ts";

export interface Project {
  id: string;
  name: string;
}

export async function createProject(db: Db, name: string, apiKey = newApiKey()) {
  const { rows } = await db.query<Project>(
    "insert into projects (name, api_key_hash) values ($1, $2) returning id, name",
    [name, sha256(apiKey)],
  );
  return { project: rows[0]!, apiKey };
}

export async function findProjectByKey(db: Db, apiKey: string): Promise<Project | undefined> {
  const { rows } = await db.query<Project>("select id, name from projects where api_key_hash = $1", [sha256(apiKey)]);
  return rows[0];
}
