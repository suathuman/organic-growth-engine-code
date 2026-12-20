import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSecret } from '../security/keychain.js';

export const CODE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PROJECT_DIR = path.dirname(CODE_DIR);
export const PIXI_BIN = path.join(CODE_DIR, '.pixi/envs/default/bin');

export type Role = 'oge_owner' | 'oge_app' | 'oge_backup' | 'oge_operator' | 'oge_guardian' | 'oge_approver' | 'oge_reviewer';
export function connectionConfig(role: Role, database = process.env.OGE_DB ?? 'oge_dev') {
  return {
    host: '127.0.0.1',
    port: Number(process.env.OGE_PGPORT ?? 55432),
    user: role,
    database,
    password: readSecret(`keychain:oge/pg/${role}`),
    // OGE_PG_APP_TAG (tests only): lets a measurement count ITS OWN connections when other runs share the database
    application_name: `oge-${role}${process.env.OGE_PG_APP_TAG ? `-${process.env.OGE_PG_APP_TAG}` : ''}`.slice(0, 63),
  };
}
