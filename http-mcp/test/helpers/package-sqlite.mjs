const { DatabaseSync } = await import('node:sqlite');
new DatabaseSync(':memory:').close();
console.log('sqlite-ok');
