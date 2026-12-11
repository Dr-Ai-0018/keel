import { addEntry } from "./add.js";
import { report } from "./report.js";
import { importLedger, exportLedger } from "./transfer.js";
import { helpText } from "./help.js";

try {
  const [file, command, ...args] = process.argv.slice(2);
  if (!file || !command) throw new Error(helpText());
  if (command === "report" && args.length === 0) {
    console.log(JSON.stringify(await report(file)));
  } else if (command === "add" && args.length === 3) {
    console.log(JSON.stringify(await addEntry(file, args)));
  } else if (command === "import" && args.length === 1) {
    await importLedger(file, args[0]);
  } else if (command === "export" && args.length === 1) {
    await exportLedger(file, args[0]);
  } else if (command === "help" && args.length === 0) {
    console.log(helpText());
  } else {
    throw new Error(helpText());
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
