with open('worker/index.ts', 'r') as f:
    content = f.read()

content = content.replace("        if (!event.epoch) {\n          console.warn(`[sync] Dropping event without epoch:`, event);\n          message.ack();\n          continue;\n        }", "        if (!event.epoch && event.source !== 'WAKEUP') {\n          console.warn(`[sync] Dropping event without epoch:`, event);\n          message.ack();\n          continue;\n        }")

with open('worker/index.ts', 'w') as f:
    f.write(content)
