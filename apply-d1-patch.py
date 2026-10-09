import re

with open('worker/db/d1.ts', 'r') as f:
    content = f.read()

with open('patch-d1.py', 'r') as f:
    patch = f.read()

# Extract replacement string from patch-d1.py
match = re.search(r'replacement = """(.*?)"""\n\ncontent = re\.sub', patch, re.DOTALL)
if match:
    replacement = match.group(1)
    
    # Try to find the start and end of the block in d1.ts
    start_idx = content.find("  async insertPaste(")
    end_idx = content.find("  async syncCreatePaste(")
    
    if start_idx != -1 and end_idx != -1:
        new_content = content[:start_idx] + replacement + "\n" + content[end_idx:]
        with open('worker/db/d1.ts', 'w') as f2:
            f2.write(new_content)
        print("Patched successfully!")
    else:
        print(f"Could not find indices. start: {start_idx}, end: {end_idx}")
else:
    print("Could not extract replacement from patch-d1.py")
