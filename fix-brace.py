with open('worker/services/outbox-sweeper.ts', 'r') as f:
    content = f.read()

content = content.replace("  }\n}\n}\n", "  }\n}\n")

with open('worker/services/outbox-sweeper.ts', 'w') as f:
    f.write(content)
