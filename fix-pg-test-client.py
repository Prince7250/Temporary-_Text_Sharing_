with open('worker/__tests__/pg-outbox-fencing.test.ts', 'r') as f:
    content = f.read()

import re
content = re.sub(
    r"vi\.mock\('pg', \(\) => \(\{\n  Pool: vi\.fn\(\(\) => \(\{\n    connect: vi\.fn\(\),\n    end: vi\.fn\(\)\n  \}\)\)\n\}\)\);",
    "vi.mock('pg', () => ({\n  Pool: vi.fn(),\n  Client: vi.fn()\n}));",
    content
)

content = content.replace(
"""  beforeEach(() => {
    mockQuery = vi.fn();
    mockClient = { query: mockQuery };

    // Fake pool
    const mockPool = {
      connect: vi.fn().mockResolvedValue({
        query: mockQuery,
        release: vi.fn()
      }),
      end: vi.fn()
    };
    
    pgAdapter = new PostgresAdapter('postgres://mock:mock@mock:5432/mock');
    (pgAdapter as any).pool = mockPool;
  });""",
"""  beforeEach(() => {
    mockQuery = vi.fn();
    mockClient = { query: mockQuery, connect: vi.fn(), end: vi.fn() };

    const pg = require('pg');
    pg.Client.mockImplementation(() => mockClient);
    
    pgAdapter = new PostgresAdapter('postgres://mock:mock@mock:5432/mock');
  });"""
)

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'w') as f:
    f.write(content)
