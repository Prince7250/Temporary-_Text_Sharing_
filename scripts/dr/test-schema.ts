import { execSync } from 'child_process';
import assert from 'assert';

function executeD1(query: string) {
    const cmd = `npx wrangler d1 execute pastedrop-staging-db --env staging --remote --command="${query}" --json`;
    const output = execSync(cmd, { encoding: 'utf-8' });
    const match = output.match(/\[\s*\{.*\}\s*\]/s);
    if (!match) throw new Error('No JSON array found in output: ' + output);
    const parsed = JSON.parse(match[0]);
    if (!parsed[0].success) throw new Error(JSON.stringify(parsed[0].error));
    return parsed[0].results;
}

async function runTests() {
    console.log('Testing Version-field defaults...');
    executeD1("INSERT INTO pastes (id, content, created_at, expires_at) VALUES ('test-v1', 'content', 100, null);");
    const paste = executeD1("SELECT version FROM pastes WHERE id = 'test-v1';");
    assert.strictEqual(paste[0].version, 1);
    
    executeD1("INSERT INTO sync_tombstones (id, deleted_at, epoch, version) VALUES ('test-t1', 200, 1, 1);");
    const tombstone = executeD1("SELECT version FROM sync_tombstones WHERE id = 'test-t1';");
    assert.strictEqual(tombstone[0].version, 1);

    console.log('Testing Outbox schema constraints and sequence IDs...');
    executeD1("INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at) VALUES ('CREATE', 'p1', '{}', 1, 1, 1000);");
    executeD1("INSERT INTO sync_outbox (operation, paste_id, payload, epoch, version, created_at) VALUES ('UPDATE', 'p1', '{}', 1, 2, 1001);");
    
    const outbox = executeD1("SELECT * FROM sync_outbox WHERE paste_id = 'p1' ORDER BY sequence_id ASC;");
    assert.strictEqual(outbox.length, 2);
    assert.strictEqual(outbox[0].status, 'PENDING');
    assert.strictEqual(outbox[0].retry_count, 0);
    assert.ok(outbox[1].sequence_id > outbox[0].sequence_id);

    console.log('Testing indexes...');
    const indexes = executeD1("PRAGMA index_list('sync_outbox');");
    const hasIndex = indexes.some((idx: any) => idx.name === 'idx_sync_outbox_status_created');
    assert.ok(hasIndex, 'Index idx_sync_outbox_status_created is missing');

    console.log('Cleaning up test data...');
    executeD1("DELETE FROM pastes WHERE id = 'test-v1';");
    executeD1("DELETE FROM sync_tombstones WHERE id = 'test-t1';");
    executeD1("DELETE FROM sync_outbox WHERE paste_id = 'p1';");

    console.log('All schema tests passed successfully!');
}

runTests().catch(e => {
    console.error(e);
    process.exit(1);
});
