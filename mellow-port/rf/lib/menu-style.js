/** Menu rows in the main menu's look: one highlighted command per line, then what it does. */
export const rows = (list) => list.map(([cmd, what], i) => `${i === list.length - 1 ? '┗' : '┣'} \`${cmd}\`${what ? ` — ${what}` : ''}`);
