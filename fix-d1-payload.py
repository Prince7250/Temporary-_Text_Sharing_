with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

import re
content = re.sub(
    r"    delete payload\.password_hash;\n    delete payload\.password_salt;\n",
    "",
    content
)

with open('worker/db/d1.ts', 'w') as f:
    f.write(content)
