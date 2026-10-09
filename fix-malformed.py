with open('worker/services/outbox-sweeper.ts', 'r') as f:
    content = f.read()

import re

replacement = """  for (const event of claimed as any[]) {
    try {
      let payloadObj;
      try {
        payloadObj = event.payload ? JSON.parse(event.payload) : undefined;
      } catch (parseErr) {
        console.error(`[sweeper] Malformed payload for event ${event.sequence_id}:`, parseErr);
        await d1Adapter.updateOutboxStatus(event.sequence_id, 'QUARANTINED');
        continue;
      }

      const formattedEvent = {
        version: 1,
        source: 'D1',
        sequence_id: event.sequence_id,
        operation: event.operation,
        pasteId: event.paste_id,
        payload: payloadObj,
        epoch: event.epoch,
        paste_version: event.version,
        timestamp: event.created_at * 1000,
        created_at: event.created_at
      };

      await processD1OutboxEvent(formattedEvent, env, d1Adapter, pgAdapter);
    } catch (err) {
      console.error(`[sweeper] Failed processing event ${event.sequence_id}:`, err);
      // Leaves it in PROCESSING; it will be retried when lease expires
    }
  }"""

content = re.sub(r"\s+for \(const event of claimed as any\[\]\) \{.*?\s*\}\s*\}", "\n" + replacement + "\n}", content, flags=re.DOTALL)

with open('worker/services/outbox-sweeper.ts', 'w') as f:
    f.write(content)

with open('worker/__tests__/sweeper.test.ts', 'r') as f:
    content2 = f.read()
content2 = content2.replace("expect(mockD1Adapter.updateOutboxStatus).not.toHaveBeenCalled();\n  });\n});", "expect(mockD1Adapter.updateOutboxStatus).toHaveBeenCalledWith(14, 'QUARANTINED');\n  });\n});")
with open('worker/__tests__/sweeper.test.ts', 'w') as f:
    f.write(content2)
