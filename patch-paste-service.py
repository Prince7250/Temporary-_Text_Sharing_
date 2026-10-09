import re

with open('worker/services/paste-service.ts', 'r') as f:
    content = f.read()

# Replace import
content = content.replace("import { getDatabase } from '../db/manager';", "import { getActiveDatabase } from '../db/manager';")

# Delete getExpectedEpoch function definition
content = re.sub(r'async function getExpectedEpoch\(.*?\}\s*', '', content, flags=re.DOTALL)

# In createPaste
content = re.sub(
    r'const db = getDatabase\(env\);\s*let expectedEpoch: number;\s*try\s*\{\s*expectedEpoch = await getExpectedEpoch\(db, env\);\s*\}\s*catch\s*\(err\)\s*\{\s*if\s*\(err instanceof EpochMismatchError\)\s*\{\s*return \{ error: err\.message, status: 503 \};\s*\}\s*throw err;\s*\}',
    '''let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: err.message, status: 503 };
    }
    throw err;
  }''',
    content
)

# In getPaste
content = re.sub(
    r'const db = getDatabase\(env\);',
    r'''let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: 'Service temporarily unavailable due to database maintenance or failover.', status: 503 };
    }
    throw err;
  }''',
    content,
    count=1
)

# In unlockPaste
content = re.sub(
    r'const db = getDatabase\(env\);',
    r'''let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) {
      return { error: 'Service temporarily unavailable due to database maintenance or failover.', status: 503 };
    }
    throw err;
  }''',
    content,
    count=1
)

# In cleanupExpired
content = re.sub(
    r'const db = getDatabase\(env\);\s*let expectedEpoch: number;\s*try\s*\{\s*expectedEpoch = await getExpectedEpoch\(db, env\);\s*\}\s*catch\s*\(err\)\s*\{\s*if\s*\(err instanceof EpochMismatchError\)\s*return 0;.*?throw err;\s*\}',
    r'''let db;
  let expectedEpoch: number;
  try {
    const active = await getActiveDatabase(env);
    db = active.db;
    expectedEpoch = active.expectedEpoch;
  } catch (err) {
    if (err instanceof EpochMismatchError) return 0; // Skip cleanup during failover
    throw err;
  }''',
    content,
    flags=re.DOTALL
)

# Now remove the inline calls to `const expectedEpoch = await getExpectedEpoch(db, env);`
content = re.sub(r'const expectedEpoch = await getExpectedEpoch\(db, env\);\s*', '', content)

with open('worker/services/paste-service.ts', 'w') as f:
    f.write(content)
