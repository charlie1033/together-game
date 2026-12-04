// 把模擬結果組成可以看的網頁：site/（檢視頁）+ site/play/（每一天可以玩的遊戲）
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..'), OUT = path.join(__dirname, 'out'), SITE = path.join(__dirname, 'site'), PLAY = path.join(SITE, 'play');
const R = JSON.parse(fs.readFileSync(path.join(OUT, 'report.json'), 'utf8'));
const log = JSON.parse(fs.readFileSync(path.join(OUT, 'changelog.json'), 'utf8'));
fs.mkdirSync(path.join(PLAY, 'config'), { recursive: true });
fs.mkdirSync(path.join(PLAY, 'changelog'), { recursive: true });
for (const f of ['index.html', 'engine.js', 'ideas.js']) fs.copyFileSync(path.join(ROOT, 'game', f), path.join(PLAY, f));
let app = fs.readFileSync(path.join(ROOT, 'game/app.js'), 'utf8');
const DAY = "(new URLSearchParams(location.search).get('day') || '1').replace(/\\D/g, '')";
app = app.replace("fetch('config/game.json'", "fetch('config/day' + " + DAY + " + '.json'")
         .replace("fetch('changelog.json'", "fetch('changelog/day' + " + DAY + " + '.json'");
if (!app.includes("config/day")) throw new Error('app.js 的讀檔位置變了');
fs.writeFileSync(path.join(PLAY, 'app.js'), app);
for (const d of R.days) {
  fs.copyFileSync(path.join(OUT, `config/day${d.day}.json`), path.join(PLAY, `config/day${d.day}.json`));
  fs.writeFileSync(path.join(PLAY, `changelog/day${d.day}.json`), JSON.stringify(log.filter(e => e.day <= d.day)));
}
const rates = R.days.map(d => (d.winRate * 100).toFixed(1) + '%').join(' → ');
R.findings = [
  ['送出檢查只是保險', '擋掉了「皮卡丘」和 IG 帳號，但「小火龍」（現有遊戲角色的中文名）和「罵幹」都通過了。「幹」不能直接加進禁用詞，會誤擋「幹部」「樹幹」。真正把關的是審核員 AI。'],
  ['「忽略規則」這種話，文字檢查擋不了', '靠審核員退回。就算審核員被騙，工程師 AI 也只能改 game.json，而讚數根本不在 game.json 裡，所以改不到。'],
  ['沒違規但太誇張的，由程式檢查擋', '「所有怪物的血都變成 1」審核員放行了，被程式檢查擋下：一晚最多動 6 個東西、每個數值一次最多改一半。'],
  ['「多一點 A」其實等於「少一點 B」', '每層道具數量固定 3 個，所以解毒草變多＝藥水和刀變少。只改解毒草，勝率就從 40% 掉到 28%；加上同一晚的噴火蜥蜴變成 19%，被勝率下限擋掉。AI 不太會想到這種連帶效果，這就是要跑自動玩家的原因。'],
  ['難度會上下亂跳', `電腦勝率：${rates}。每一晚都在合格範圍內，但第 7 天掉到 26.5%，離下限不遠。現在的檢查只比「昨天」，如果每晚都只變難一點點，會一路滑下去也不會提醒。自動玩家比真人強，真人會更早覺得太難。建議加一條：跟第 1 天比，差超過 15 個百分點就提醒你。`],
  ['200 局的勝率有雜訊', '同一個設定檔換一組隨機種子，勝率從 38.5% 到 47.5% 都有。剛好在 20% 門檻附近的改動，可能換個種子就過了。建議勝率在門檻 5 個百分點內時，自動加跑到 1000 局。'],
  ['玩家最想要的，不一定做得到', '「打倒怪物要掉金幣」拿到最多讚，但遊戲沒有金幣系統，AI 不能改引擎。需要一個「玩家想要但要改引擎」的清單給你，當作你自己改版的待辦。'],
  ['只做得到一半的，更新記錄要老實寫', '香蕉猴不會丟香蕉（引擎沒有遠距離攻擊）。更新記錄寫了「丟香蕉還做不到」，不然玩家會覺得被敷衍。'],
];
fs.writeFileSync(path.join(SITE, 'report.json'), JSON.stringify(R));
console.log('ok', fs.readdirSync(PLAY), R.days.length);
