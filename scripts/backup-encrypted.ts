/** Operator script: encrypted streaming backup of a database (default oge_dev) + CAS manifest. Usage: tsx scripts/backup-encrypted.ts [db] */
import { connectionConfig } from '../infrastructure/database/config.js';
import { encryptedBackup } from '../infrastructure/database/encrypted-backup.js';
const db = process.argv[2] ?? 'oge_dev';
console.log(JSON.stringify(await encryptedBackup(db, connectionConfig('oge_backup', db))));
