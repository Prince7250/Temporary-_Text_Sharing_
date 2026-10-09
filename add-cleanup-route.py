with open('worker/index.ts', 'r') as f:
    content = f.read()

cleanup_route = """      if (pathname === '/api/dr/run-cleanup') {
        const deleted = await cleanupExpired(env);
        return new Response(JSON.stringify({ deleted }), { headers: { 'Content-Type': 'application/json' } });
      }
"""
content = content.replace("if (pathname === '/api/dr/run-sync') {", cleanup_route + "      if (pathname === '/api/dr/run-sync') {")

with open('worker/index.ts', 'w') as f:
    f.write(content)
