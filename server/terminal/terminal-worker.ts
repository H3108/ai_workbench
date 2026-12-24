import pty from "node-pty";

const cwd = process.argv[2] || process.cwd();
const cols = Number(process.argv[3]) || 100;
const rows = Number(process.argv[4]) || 24;
const shell = process.env.SHELL || (process.platform === "win32" ? "powershell.exe" : "/bin/sh");
const args = process.platform === "win32" ? [] : ["-l"];
const terminal = pty.spawn(shell, args, {
  name: "xterm-256color",
  cols,
  rows,
  cwd,
  env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
});

terminal.onData((data) => process.stdout.write(data));
terminal.onExit(({ exitCode }) => process.exit(Number.isInteger(exitCode) ? exitCode : 0));
// Preserve multi-byte input when the parent splits a paste across pipe writes.
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data: string) => terminal.write(data));
process.stdin.on("end", () => terminal.kill());
process.on("message", (message) => {
  if (
    message &&
    typeof message === "object" &&
    "type" in message &&
    message.type === "resize" &&
    "cols" in message &&
    "rows" in message &&
    typeof message.cols === "number" &&
    typeof message.rows === "number" &&
    Number.isInteger(message.cols) && message.cols >= 20 && message.cols <= 500 &&
    Number.isInteger(message.rows) && message.rows >= 5 && message.rows <= 200
  )
    terminal.resize(message.cols, message.rows);
});
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    try {
      terminal.kill();
    } finally {
      process.exit(0);
    }
  });
