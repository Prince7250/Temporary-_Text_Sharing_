with open('worker/__tests__/pg-outbox-fencing.test.ts', 'r') as f:
    content = f.read()

import re
content = re.sub(
    r"import \{ PostgresAdapter \} from '../db/postgres';",
    "import { PostgresAdapter } from '../db/postgres';\nimport { vi } from 'vitest';\nvi.mock('pg', () => ({\n  Pool: vi.fn(() => ({\n    connect: vi.fn(),\n    end: vi.fn()\n  }))\n}));",
    content
)

with open('worker/__tests__/pg-outbox-fencing.test.ts', 'w') as f:
    f.write(content)
