import { validateRecord } from "./storage.js";

export function parseLedgerCsv(text) {
  let line = 1;
  let rowStart = 1;
  const fail = () => { throw new Error(`Invalid CSV at line ${rowStart}`); };
  if (typeof text !== "string") fail();
  const input = text.replace(/^\uFEFF/, "");
  const result = [];
  let header = false;
  let fields = [];
  let field = "";
  let mode = "start";
  let touched = false;
  function finish() {
    if (!touched && fields.length === 0 && field === "") return;
    fields.push(field);
    if (!header) {
      if (fields.length !== 3 || fields.join(",") !== "date,category,cents") fail();
      header = true;
    } else {
      if (fields.length !== 3 || !/^[+-]?\d+$/.test(fields[2])) fail();
      try {
        result.push(validateRecord({ date: fields[0], category: fields[1], cents: Number(fields[2]) }));
      } catch { fail(); }
    }
    fields = [];
    field = "";
    mode = "start";
    touched = false;
  }
  for (let index = 0; index < input.length; index++) {
    const character = input[index];
    if (mode === "quoted") {
      if (character === '"') {
        if (input[index + 1] === '"') { field += '"'; index++; }
        else mode = "closed";
      } else {
        field += character;
        if (character === "\n") line++;
      }
      continue;
    }
    if (character === "\n" || character === "\r") {
      if (character === "\r") {
        if (input[index + 1] !== "\n") fail();
        index++;
      }
      finish();
      line++;
      rowStart = line;
    } else if (character === ",") {
      touched = true;
      fields.push(field);
      field = "";
      mode = "start";
    } else if (character === '"') {
      if (mode !== "start") fail();
      touched = true;
      mode = "quoted";
    } else {
      if (mode === "closed") fail();
      touched = true;
      field += character;
      mode = "plain";
    }
  }
  if (mode === "quoted") fail();
  finish();
  if (!header) fail();
  return result;
}
