// Автоперевод намайненного с майнинг-кошелька на ваш основной адрес.
// Запуск:  MNEMONIC="word1 word2 ... word24" node sweep.js
// Мнемоники НИКОГДА не храните в коде. Используйте только отдельный майнинг-кошелёк.

import { TonClient, WalletContractV4, WalletContractV5R1, internal, toNano, fromNano, SendMode } from "@ton/ton";
import { mnemonicToPrivateKey, keyPairFromSeed } from "@ton/crypto";
import http from "node:http";
import bip39 from "bip39";
import { derivePath } from "ed25519-hd-key";
import { Address, beginCell } from "@ton/core";

const TARGET = Address.parse(
  process.env.TARGET || "UQB6JwfJy7S064pjFIb5fv05AyWmGWmOwCCnO49KXNg3st9q"
);
const ENDPOINT = process.env.ENDPOINT || "https://toncenter.com/api/v2/jsonRPC";
const API_KEY = process.env.API_KEY || undefined;       // ключ toncenter (желательно)
const WALLET_VERSION = (process.env.WALLET_VERSION || "v4").toLowerCase(); // "v4" или "v5r1"
const JETTON_MASTER = process.env.JETTON_MASTER || "";  // адрес мастера жетона, если майните жетон
const RESERVE = toNano(process.env.RESERVE || "0.1");   // сколько оставить на комиссии
const MIN_SWEEP = toNano(process.env.MIN_SWEEP || "1"); // минимум для отправки
const INTERVAL_MIN = Number(process.env.INTERVAL_MIN || 10);
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || "127.0.0.1"; // 0.0.0.0 — открыть для всей сети

if (!process.env.MNEMONIC) throw new Error("Задайте переменную окружения MNEMONIC");

const client = new TonClient({ endpoint: ENDPOINT, apiKey: API_KEY });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const words = process.env.MNEMONIC.trim().split(/\s+/);
let key;
if (words.length === 12) {
  // 12 слов = BIP39, путь TON: m/44'/607'/0'
  const seed = bip39.mnemonicToSeedSync(words.join(" "));
  key = keyPairFromSeed(derivePath("m/44'/607'/0'", seed.toString("hex")).key);
} else {
  key = await mnemonicToPrivateKey(words); // 24 слова (классический формат TON)
}
const wallet =
  WALLET_VERSION === "v5r1"
    ? WalletContractV5R1.create({ workchain: 0, publicKey: key.publicKey })
    : WalletContractV4.create({ workchain: 0, publicKey: key.publicKey });
const contract = client.open(wallet);
console.log("Майнинг-кошелёк:", wallet.address.toString({ bounceable: false }));
console.log("Получатель:     ", TARGET.toString({ bounceable: false }));

// ---- мини-сервер статуса (секретов не показывает) ----
const status = {
  started: new Date().toISOString(),
  wallet: wallet.address.toString({ bounceable: false }),
  target: TARGET.toString({ bounceable: false }),
  balance: null,
  lastCheck: null,
  lastSweep: null,
  sweeps: 0,
  lastError: null,
};

http
  .createServer((req, res) => {
    if (req.url === "/status") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify(status, null, 2));
    }
    if (req.url === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>TON sweeper</title>
<body style="font-family:sans-serif;max-width:640px;margin:2em auto;padding:0 1em">
<h2>TON sweeper работает</h2>
<p><b>Майнинг-кошелёк:</b><br>${status.wallet}</p>
<p><b>Получатель:</b><br>${status.target}</p>
<p><b>Баланс:</b> ${status.balance ?? "—"}</p>
<p><b>Отправок:</b> ${status.sweeps}</p>
<p><b>Последняя проверка:</b> ${status.lastCheck ?? "—"}</p>
<p><b>Последняя отправка:</b> ${status.lastSweep ?? "—"}</p>
<p><b>Ошибка:</b> ${status.lastError ?? "нет"}</p>
<p><a href="/status">JSON</a></p>`);
    }
    res.writeHead(404);
    res.end("not found");
  })
  .listen(PORT, HOST, () => console.log(`Статус: http://${HOST}:${PORT}`));

async function send(messages) {
  const seqno = await contract.getSeqno();
  await contract.sendTransfer({
    secretKey: key.secretKey,
    seqno,
    sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages,
  });
  for (let i = 0; i < 30; i++) { // ждём подтверждения (~1 мин)
    await sleep(3000);
    if ((await contract.getSeqno()) > seqno) return true;
  }
  console.log("Транзакция не подтвердилась вовремя, проверю в следующем цикле");
  return false;
}

async function sweepJetton() {
  if (!JETTON_MASTER) return;
  const master = Address.parse(JETTON_MASTER);
  const r1 = await client.runMethod(master, "get_wallet_address", [
    { type: "slice", cell: beginCell().storeAddress(wallet.address).endCell() },
  ]);
  const jettonWallet = r1.stack.readAddress();
  let balance = 0n;
  try {
    const r2 = await client.runMethod(jettonWallet, "get_wallet_data");
    balance = r2.stack.readBigNumber();
  } catch { return; } // жетон-кошелёк ещё не создан — майнить нечего
  if (balance <= 0n) return;

  const body = beginCell()
    .storeUint(0x0f8a7ea5, 32)      // transfer (TEP-74)
    .storeUint(0, 64)               // query_id
    .storeCoins(balance)            // сумма жетонов
    .storeAddress(TARGET)           // получатель
    .storeAddress(wallet.address)   // response_destination (сдача комиссии)
    .storeBit(0)                    // custom_payload
    .storeCoins(0)                  // forward_ton_amount
    .storeBit(0)                    // forward_payload
    .endCell();

  console.log("Отправляю жетоны (raw):", balance.toString());
  await send([internal({ to: jettonWallet, value: toNano("0.05"), bounce: true, body })]);
}

async function sweepNative() {
  const balance = await client.getBalance(wallet.address);
  status.balance = fromNano(balance);
  const amount = balance - RESERVE;
  if (amount < MIN_SWEEP) {
    console.log(`Баланс ${fromNano(balance)} — меньше порога, жду`);
    return;
  }
  console.log("Отправляю монет:", fromNano(amount));
  if (await send([internal({ to: TARGET, value: amount, bounce: false })])) {
    status.sweeps++;
    status.lastSweep = new Date().toISOString();
  }
}

while (true) {
  try {
    await sweepJetton();
    await sweepNative();
    status.lastError = null;
  } catch (e) {
    status.lastError = e.message;
    console.error("Ошибка:", e.message);
  }
  status.lastCheck = new Date().toISOString();
  await sleep(INTERVAL_MIN * 60 * 1000);
}
