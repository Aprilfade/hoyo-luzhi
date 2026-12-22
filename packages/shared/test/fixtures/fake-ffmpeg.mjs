import fs from "node:fs";
import path from "node:path";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const [mode, ...args] = process.argv.slice(2);

if (mode === "worker") {
  const output = args[0];
  const duration = Number(args[1]);
  const fail = args.includes("fail");
  if (args.includes("failfast")) {
    process.stderr.write("fake worker fast failure\n");
    process.exit(2);
  }
  for (let step = 1; step <= 4; step++) {
    await sleep(15);
    process.stdout.write(`frame=${step}\nout_time_us=${Math.round((duration * step) / 4 * 1_000_000)}\n`);
  }
  if (fail) {
    process.stderr.write("fake worker failure\n");
    process.exit(2);
  }
  fs.writeFileSync(output, String(duration));
} else if (mode === "hang") {
  const ready = args[0];
  if (ready) fs.writeFileSync(ready, "ready");
  setInterval(() => {}, 1000);
} else if (mode === "concat") {
  const output = args[0];
  const list = fs.readFileSync(path.join(process.cwd(), "concat-list.txt"), "utf8");
  const files = [...list.matchAll(/file '([^']+)'/g)].map((match) => match[1]);
  const content = files
    .map((file) => fs.readFileSync(path.join(process.cwd(), file), "utf8"))
    .join("|");
  fs.writeFileSync(output, content);
} else {
  process.stderr.write(`unknown fake mode: ${mode}\n`);
  process.exit(3);
}
