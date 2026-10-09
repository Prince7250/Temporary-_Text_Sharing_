with open('worker/__tests__/d1-tombstone.test.ts', 'r') as f:
    content = f.read()

content = content.replace("stmts[1].query", "stmts[2].query")
content = content.replace("stmts[1].args", "stmts[2].args")
content = content.replace("// 2nd statement: DELETE FROM pastes", "// 3rd statement: DELETE FROM pastes")

with open('worker/__tests__/d1-tombstone.test.ts', 'w') as f:
    f.write(content)
