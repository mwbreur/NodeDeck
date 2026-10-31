with open('app.js', 'r') as f:
    lines = f.readlines()

delete_block = """
        // --- DELETE USER WORKFLOW DELEGATION ---
        const deleteBtn = target.closest('[data-delete-id]');
        if (deleteBtn) {
          const userId = parseInt(deleteBtn.getAttribute('data-delete-id'), 10);
          const userName = deleteBtn.getAttribute('data-user-name');

          if (confirm(`Are you absolutely sure you want to permanently remove ${userName} (#${userId})?`)) {
            this.userDataStore = this.userDataStore.filter(user => user.id !== userId);
            this.dom.mainContent.innerHTML = PORTAL_VIEWS.renderUsersTable(this.userDataStore);
            if (typeof Toast !== 'undefined') {
              Toast.show(`Successfully deleted account profile for ${userName}`, "error");
            }
          }
          return;
        }
"""

out = []
inserted = False
for i, line in enumerate(lines):
    out.append(line)
    if not inserted and 'return;' in line and i > 0 and 'Toast.show' in lines[i-1]:
        out.append(delete_block)
        inserted = True

with open('app.js', 'w') as f:
    f.writelines(out)

if inserted:
    print("app.js patched successfully")
else:
    print("ERROR: Insertion point not found")
