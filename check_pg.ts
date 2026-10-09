import { Client } from 'pg';
import fs from 'fs';

async function main() {
  const client = new Client({
    connectionString: "postgres://mock_test_do_not_use"
  });
  
  // Wait, I need the actual staging PG connection string. 
  // Is it in the env or wrangler config?
}
main();
