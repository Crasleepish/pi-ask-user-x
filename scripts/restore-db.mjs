import { DatabaseSync } from 'node:sqlite';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const [sourceArg,targetArg,...extra] = process.argv.slice(2);
if(!sourceArg||!targetArg||extra.length) throw Error('Usage: node scripts/restore-db.mjs <trusted-backup.sqlite3> <new-database.sqlite3>');
const [source,target]=[sourceArg,targetArg].map(p=>resolve(p));
if([target,`${target}-wal`,`${target}-shm`].some(p=>existsSync(p))) throw Error('Destination or SQLite side file already exists; existing files will not be overwritten.');
const db=new DatabaseSync(source,{readOnly:true});
try {
   if(db.prepare('PRAGMA quick_check').get()?.quick_check!=='ok') throw Error('Backup failed SQLite integrity check.');
   if(!db.prepare('SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1').get()) throw Error('Missing Ask User X schema.');
   mkdirSync(dirname(target),{recursive:true,mode:0o700});
   closeSync(openSync(target,'wx',0o600));
   try {
      db.prepare('VACUUM INTO ?').run(target);
      for(const p of [target,dirname(target)]) {
         const f=openSync(p,'r');
         try { fsyncSync(f); } finally { closeSync(f); }
      }
   } catch(e) { unlinkSync(target); throw e; }
   console.log(`Restored to new database: ${target}`);
} finally { db.close(); }
