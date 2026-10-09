with open('worker/__tests__/pg-outbox-fencing.test.ts', 'r') as f:
    content = f.read()

import re
content = re.sub(
    r"import \{ vi \} from 'vitest';\nvi\.mock\('pg', \(\) => \(\{\n  Pool: vi\.fn\(\),\n  Client: vi\.fn\(\)\n\}\)\);",
    "import { vi } from 'vitest';",
    content
)

content = content.replace(
"""  beforeEach(() => {
    mockQuery = vi.fn();
    mockClient = { query: mockQuery, connect: vi.fn(), end: vi.fn() };

    const pg = require('pg');
    pg.Client.mockImplementation(() => mockClient);
    
    pgAdapter = new PostgresAdapter('postgres://mock:mock@mock:5432/mock');
  });""",
"""  beforeEach(() => {
    mockQuery = vi.fn();
    mockClient = { query: mockQuery, connect: vi.fn(), end: vi.fn() };
    pgAdapter = new PostgresAdapter('postgres://mock:mock@mock:5432/mock');
    (pgAdapter as any).withClient = async (fn: any) => fn(mockClient);
  });"""
)

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'w') as f:
    f.write(content)
