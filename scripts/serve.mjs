// 独立启动翻译服务，不依赖 magpie 的插件宿主。
// 用法：node serve.mjs（或双击 start-server.cmd）
//
// 如果服务已经在跑（插件宿主起的，或上一个独立实例），直接提示并退出，
// 不会出现两个实例抢端口。
import { startServer } from "../src/server.mjs";

const info = await startServer({ options: {} });

if (info.already) {
  console.log("");
  console.log("  翻译服务已经在运行了");
  console.log("  地址: http://127.0.0.1:" + info.port);
  console.log("  不需要再起一个，直接去 magpie 里打开「翻译」即可。");
  console.log("");
  process.exit(0);
}

if (!info.listening) {
  console.error("  启动失败：3481-3484 端口都被占用了。");
  process.exit(1);
}

console.log("");
console.log("  翻译服务已就绪");
console.log("  地址: http://127.0.0.1:" + info.port);
console.log("  这个窗口最小化即可，关掉窗口服务就停了");
console.log("");

process.on("SIGINT", async () => {
  await info.close();
  process.exit(0);
});
