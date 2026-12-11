export function helpText() {
  return [
    "用法：node src/cli.js <账本路径> <命令>；金额为整数分，正为收入、负为支出",
    "add <日期> <类别> <整数分>",
    "report",
    "import <源文件>",
    "export <目标文件>",
    "help",
  ].join("\n");
}
