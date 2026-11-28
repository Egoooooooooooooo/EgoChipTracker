// 运行方式：在此目录执行 node --test tests.mjs。直接加载网页内的生产代码。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInThisContext } from 'node:vm';

const html = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
function source(id) {
  const section = scripts.find(([, attrs]) => new RegExp('\\bid=["\']' + id + '["\']').test(attrs));
  assert.ok(section, '找不到网页脚本 ' + id);
  return section[2];
}
const { Rules, Clock, Store } = runInThisContext(
  '(function(){' + ['rules', 'clock', 'store'].map(source).join('\n') + '\nreturn {Rules, Clock, Store};})()'
);

const standard = { mode: 'tournament', sb: 50, bb: 100, ante: 0,
  interval: 15, multiplier: 2, scaleAnte: true, rebuy: true };
const sum = xs => xs.reduce((a, b) => a + b, 0);

function table(stacks = [1000, 1000, 1000], changes = {}, dealer = 0) {
  const seats = stacks.map((stack, i) => ({ name: '座位' + (i + 1), stack }));
  return Rules.create({ ...standard, ...changes }, seats, dealer);
}

function conserved(s) {
  Rules.validate(s);
  for (const p of s.players) {
    for (const n of [p.stack, p.round, p.total]) assert.ok(Number.isSafeInteger(n) && n >= 0);
    assert.ok(p.round <= p.total);
  }
  assert.equal(sum(s.players.map(p => p.stack + p.total)), s.initialTotal + s.addedTotal);
  if (s.actor !== null) {
    const p = s.players[s.actor];
    assert.ok(p.inHand && !p.folded && p.stack > 0 && !p.eliminated);
  }
}
function act(s, kind, target) {
  Rules.act(s, s.actor, kind, target);
  conserved(s);
}
function finishBetting(s) {
  let count = 0;
  while (s.actor !== null) {
    assert.ok(++count <= 50, '下注轮没有终止');
    act(s, Rules.legal(s).canCheck ? 'check' : 'call');
  }
  assert.equal(s.stage, 'showdown');
}
function failsWithoutChange(s, f) {
  const before = JSON.stringify(s);
  assert.throws(f, /[\u3400-\u9fff]/, '错误信息应该说明非法原因');
  assert.equal(JSON.stringify(s), before);
}
function sidePotExample() {
  const s = table([100, 200, 300, 300], { sb: 25, bb: 50 });
  assert.equal(s.actor, 3);
  act(s, 'allin');
  for (let i = 0; i < 3; i++) act(s, 'call');
  assert.equal(s.stage, 'showdown');
  return s;
}

test('多人完整手牌经过四轮行动，结算并轮换庄家', () => {
  const s = table();
  const phases = [];
  const actors = [];
  while (s.actor !== null) {
    phases.push(s.stage);
    actors.push(s.actor);
    act(s, Rules.legal(s).canCheck ? 'check' : 'call');
  }
  assert.deepEqual(phases, ['preflop','flop','turn','river'].flatMap(x => [x,x,x]));
  assert.deepEqual(actors, [0,1,2,1,2,0,1,2,0,1,2,0]);
  Rules.settle(s, [[0]]);
  assert.equal(s.stage, 'complete');
  assert.deepEqual(s.players.map(p => p.stack), [1200,900,900]);
  assert.deepEqual(s.reports.at(-1).rows.map(p => p.net), [200,-100,-100]);
  assert.equal(sum(s.players.map(p => p.total)), 0);
  conserved(s);
  Rules.next(s, 1);
  assert.equal(s.dealer, 1);
  assert.equal(s.hand, 2);
  conserved(s);
});

test('双人庄位与大小盲顺序正确，大盲保留翻牌前行动', () => {
  const s = table([1000,1000]);
  assert.deepEqual([s.dealer,s.sbSeat,s.bbSeat,s.actor], [0,0,1,0]);
  act(s, 'call');
  assert.equal(s.actor, 1);
  assert.ok(Rules.legal(s).canRaise);
  act(s, 'check');
  assert.deepEqual([s.stage,s.actor], ['flop',1]);
});

test('三人转为双人时避免前一手大盲连续缴纳大盲', () => {
  const s = table([100,1000,1000]);
  finishBetting(s);
  Rules.settle(s, [[1]]);
  assert.equal(s.players[0].eliminated, true);
  Rules.next(s, 1);
  assert.deepEqual([s.dealer,s.sbSeat,s.bbSeat,s.actor], [2,2,1,2]);
});

test('非法过牌、轮外行动、加注范围及非法整数均不推进状态', () => {
  const s = table();
  failsWithoutChange(s, () => Rules.act(s, s.actor, 'check'));
  failsWithoutChange(s, () => Rules.act(s, 2, 'call'));
  failsWithoutChange(s, () => Rules.act(s, s.actor, 'bet', 400));
  for (const amount of [-20, 0, '', null, 199, 250.5, 1001, NaN, Infinity])
    failsWithoutChange(s, () => Rules.act(s, s.actor, 'raise', amount));
});

test('完整加注增量及加注至金额按本轮总额计算', () => {
  const s = table();
  act(s, 'raise', 300);
  assert.deepEqual([s.high, s.lastRaise, Rules.legal(s).min], [300,200,500]);
  const prior = s.players[1].stack;
  act(s, 'raise', 500);
  assert.equal(prior - s.players[1].stack, 450);
  assert.equal(s.players[1].round, 500);
  assert.equal(Rules.legal(s).min, 700);
});

test('不足额全下跟注不降低桌面下注，也不会淘汰尚在牌局的玩家', () => {
  const s = table([1000,175,1000]);
  act(s, 'raise', 300);
  act(s, 'call');
  assert.equal(s.players[1].stack, 0);
  assert.equal(s.players[1].eliminated, false);
  assert.equal(s.players[1].total, 175);
  assert.equal(s.high, 300);
  assert.equal(s.actor, 2);
});

test('不足额全下只对面对累计完整增量的座位重新开放加注', () => {
  const s = table([200,1000,1000,1000,140,1000]);
  act(s, 'call');                  // 座位 4 面对 100
  act(s, 'allin');                 // 140
  assert.equal(s.lastRaise, 100);
  act(s, 'call');                  // 座位 6 面对 140
  act(s, 'allin');                 // 200
  act(s, 'call');
  act(s, 'call');
  assert.equal(s.actor, 3);
  assert.ok(Rules.legal(s).canRaise);
  assert.equal(Rules.legal(s).min, 300);
  act(s, 'call');
  assert.equal(s.actor, 5);
  assert.ok(!Rules.legal(s).canRaise && !Rules.legal(s).canAllin);
  failsWithoutChange(s, () => Rules.act(s, 5, 'raise', 300));
  failsWithoutChange(s, () => Rules.act(s, 5, 'allin'));
  act(s, 'call');
  assert.equal(s.stage, 'flop');
});

test('按实际全下金额生成 400 / 300 / 200 三个底池，并分别结算', () => {
  const s = sidePotExample();
  const pots = Rules.pots(s);
  assert.deepEqual(pots.map(p => p.amount), [400,300,200]);
  assert.deepEqual(pots.map(p => p.eligible), [[0,1,2,3],[1,2,3],[2,3]]);
  failsWithoutChange(s, () => Rules.settle(s, [[0],[0],[2]]));
  failsWithoutChange(s, () => Rules.settle(s, [[0],[],[2]]));
  const winners = [[0],[1],[3]];
  assert.deepEqual(Rules.preview(s, winners), [400,300,0,200]);
  Rules.settle(s, winners);
  assert.deepEqual(s.players.map(p => p.stack), [400,300,0,200]);
  failsWithoutChange(s, () => Rules.settle(s, winners));
  conserved(s);
});

test('弃牌者的死钱保留；相同资格的层合并后再平分，避免重复分配零头', () => {
  const s = table([100,100,100,100,100], { sb: 1, bb: 2, ante: 1 });
  act(s, 'raise', 4); // 3 号位
  act(s, 'fold');     // 4 号位仅缴纳前注
  act(s, 'call');     // 0 号位
  act(s, 'fold');     // 小盲
  act(s, 'fold');     // 大盲
  finishBetting(s);
  const pots = Rules.pots(s);
  assert.equal(sum(pots.map(p => p.amount)), 16);
  for (const p of pots) assert.deepEqual(p.eligible, [0,3]);
  assert.deepEqual(Rules.preview(s, pots.map(() => [0,3])), [8,0,0,8,0]);
});

test('平局余筹从庄家左侧起按顺时针分给赢家', () => {
  const s = table([100,100,100], { sb: 1, bb: 2, ante: 1 });
  finishBetting(s);
  assert.deepEqual(Rules.preview(s, [[0,2]]), [4,0,5]);
  Rules.settle(s, [[0,2]]);
  conserved(s);
});

test('退还未匹配下注并跳过干边池下注机会', () => {
  const s = table([5000,700]);
  act(s, 'allin');
  act(s, 'call');
  assert.equal(s.stage, 'showdown');
  assert.equal(s.actor, null);
  assert.deepEqual(s.players.map(p => p.total), [700,700]);
  assert.equal(s.players[0].stack, 4300);
  assert.equal(Rules.pots(s)[0].amount, 1400);
});

test('只剩一人未弃牌自动结算，报告与守恒正确', () => {
  const s = table();
  act(s, 'raise', 400);
  act(s, 'fold');
  act(s, 'fold');
  assert.equal(s.stage, 'complete');
  assert.deepEqual(s.players.map(p => p.stack), [1150,950,900]);
  assert.equal(s.reports.at(-1).rows[0].net, 150);
  conserved(s);
});

test('前注不计入本轮；短大盲与短前注不降低多人最低入池标准', () => {
  const s = table([1000,1000,45,7], { ante: 10 });
  assert.deepEqual(s.players.map(p => p.total), [10,60,45,7]);
  assert.deepEqual(s.players.map(p => p.round), [0,50,35,0]);
  assert.equal(s.actor, 0);
  assert.equal(Rules.legal(s).call, 100);
  assert.equal(Rules.legal(s).min, 200);
  assert.equal(s.players[3].stack, 0);
  conserved(s);
  finishBetting(s);
  assert.deepEqual(Rules.pots(s).map(p => p.amount), [28,114,130]);
});

test('淘汰、仅局间重购、关闭重购及确认锦标赛冠军', () => {
  const s = sidePotExample();
  failsWithoutChange(s, () => Rules.topup(s, 2, 150));
  Rules.settle(s, [[3],[3],[3]]);
  assert.deepEqual(s.players.map(p => p.eliminated), [true,true,true,false]);
  const finished = structuredClone(s);
  Rules.finish(finished);
  assert.ok(finished.ended);
  failsWithoutChange(finished, () => Rules.next(finished, 1));
  const blocked = structuredClone(s);
  blocked.config.rebuy = false;
  failsWithoutChange(blocked, () => Rules.topup(blocked, 2, 150));
  Rules.topup(s, 2, 150);
  assert.equal(s.players[2].eliminated, false);
  assert.equal(s.addedTotal, 150);
  assert.equal(s.history.at(-1).amount, 150);
  Rules.next(s, 1);
  assert.ok(s.players[2].inHand);
  conserved(s);
});

test('常规赛零筹码可回桌，盲注保持不变，可给有筹码的玩家补码', () => {
  const s = table([100,100], { mode: 'regular', rebuy: false });
  finishBetting(s);
  Rules.settle(s, [[1]]);
  assert.equal(s.players[0].eliminated, false);
  Rules.topup(s, 0, 250);
  Rules.topup(s, 1, 50);
  Rules.next(s, 1);
  assert.deepEqual([s.sb,s.bb,s.addedTotal], [50,100,300]);
  conserved(s);
});

test('时间戳计时、暂停与恢复，漏过多个等级后于下一手升盲', () => {
  const clock = Clock.create(1000);
  const s = table(undefined, { ante: 4 });
  const interval = s.config.interval * 60000;
  const late = 1000 + 3 * interval + 2100;
  assert.equal(Clock.elapsed(clock, late), late - 1000);
  Clock.toggle(clock, late);
  assert.equal(Clock.elapsed(clock, late + 50000), late - 1000);
  Clock.toggle(clock, late + 50000);
  assert.equal(Clock.elapsed(clock, late + 51000), late);
  assert.deepEqual([s.sb,s.bb,s.level,s.ante], [50,100,1,4]);
  const due = Clock.level(clock, s.config, late + 51000);
  assert.equal(due, 4);
  act(s, 'fold');
  act(s, 'fold');
  assert.equal(s.level, 1);
  Rules.next(s, due);
  assert.deepEqual([s.sb,s.bb,s.level,s.ante], [400,800,4,32]);
  conserved(s);
});

function savedAction(session, kind) {
  Store.commit(session, kind, s => { Rules.act(s, s.actor, kind); });
}
function gameExceptUndoLog(s) {
  const clone = structuredClone(s);
  clone.history = clone.history.filter(e => !e.type.includes('撤销'));
  return clone;
}

test('非法事务整体回滚，撤销恢复行动与跨轮状态且计时不倒退', () => {
  const session = Store.create(table([1000,1000]), 1000);
  const initial = structuredClone(session.game);
  const before = JSON.stringify(session);
  assert.throws(() => Store.commit(session, '错误扣款', s => { s.players[0].stack++; }));
  assert.equal(JSON.stringify(session), before);
  savedAction(session, 'call');
  const beforeFlop = structuredClone(session.game);
  savedAction(session, 'check');
  assert.equal(session.game.stage, 'flop');
  const timer = structuredClone(session.clock);
  Store.undo(session);
  assert.deepEqual(gameExceptUndoLog(session.game), gameExceptUndoLog(beforeFlop));
  Store.undo(session);
  assert.deepEqual(gameExceptUndoLog(session.game), gameExceptUndoLog(initial));
  assert.deepEqual(session.clock, timer);
  assert.equal(session.game.history.filter(e => e.type.startsWith('撤销「')).length, 2);
});

test('撤销已结算和新一手可恢复底池、庄位、玩家资格及历史报告', () => {
  const session = Store.create(sidePotExample(), 1000);
  const showdown = structuredClone(session.game);
  Store.commit(session, '结算', s => { Rules.settle(s, [[0],[1],[3]]); });
  const complete = structuredClone(session.game);
  Store.commit(session, '开始下一局', s => { Rules.next(s, 1); });
  Store.undo(session);
  assert.deepEqual(gameExceptUndoLog(session.game), gameExceptUndoLog(complete));
  Store.undo(session);
  assert.deepEqual(gameExceptUndoLog(session.game), gameExceptUndoLog(showdown));
  conserved(session.game);
});

test('存档 JSON 往返恢复完整状态、撤销历史和主题，恢复后的计时暂停', () => {
  const session = Store.create(table(), 1000);
  savedAction(session, 'call');
  for (const theme of ['dark','light']) {
    const encoded = Store.encode(session, theme, 3400);
    const decoded = Store.decode(encoded);
    assert.deepEqual(decoded.session.game, session.game);
    assert.deepEqual(decoded.session.undo, session.undo);
    assert.equal(decoded.theme, theme);
    assert.equal(decoded.session.clock.since, null);
    assert.equal(Clock.elapsed(decoded.session.clock, 59999), 2400);
    Store.undo(decoded.session);
    conserved(decoded.session.game);
  }
  assert.throws(() => Store.decode('{"corrupt":true}'));
  assert.throws(() => Store.decode('{'));
});

// 逐个筹码高度求和，作为独立于生产代码的底池资格与金额校验。
function expectedPots(s) {
  const totals = s.players.map(p => p.total);
  const layers = new Map();
  for (let chip = 1; chip <= Math.max(...totals); chip++) {
    const contributors = s.players.map((p, i) => p.total >= chip ? i : -1).filter(i => i >= 0);
    const eligible = contributors.filter(i => !s.players[i].folded && s.players[i].inHand);
    const key = eligible.join(',');
    layers.set(key, (layers.get(key) || 0) + contributors.length);
  }
  return layers;
}

test('固定种子随机手牌覆盖全部人数、短码、前注、平分及逐步守恒', t => {
  const handCount = 18000;
  let seed = 0x7a8e31b9;
  const random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32);
  const integer = n => Math.floor(random() * n);
  let actions = 0, contested = 0;
  for (let h = 0; h < handCount; h++) {
    const n = 2 + h % 9;
    const stacks = Array.from({ length: n }, () => 1 + integer(90));
    const s = table(stacks, { sb: 2, bb: 4, ante: integer(6) }, integer(n));
    conserved(s);
    let steps = 0;
    while (s.actor !== null) {
      assert.ok(++steps < 500, '状态机陷入循环');
      const l = Rules.legal(s);
      const choice = random();
      if (choice < .16) act(s, 'fold');
      else if (choice < .29 && l.canAllin) act(s, 'allin');
      else if (choice < .49 && (l.canBet || l.canRaise))
        act(s, l.canBet ? 'bet' : 'raise', l.min + integer(l.max - l.min + 1));
      else act(s, l.canCheck ? 'check' : 'call');
      actions++;
    }
    if (s.stage === 'showdown') {
      const pots = Rules.pots(s);
      const expected = expectedPots(s);
      for (const p of pots) {
        assert.ok(!p.unmatched && p.eligible.length > 0);
        const key = [...p.eligible].sort((a,b) => a-b).join(',');
        expected.set(key, (expected.get(key) || 0) - p.amount);
      }
      assert.ok([...expected.values()].every(x => x === 0), '独立逐筹码边池核算不符');
      const winners = pots.map(p => {
        const ties = p.eligible.filter(() => random() < .3);
        return ties.length ? ties : [p.eligible[integer(p.eligible.length)]];
      });
      const awards = Rules.preview(s, winners);
      const expectedStacks = s.players.map((p,i) => p.stack + awards[i]);
      Rules.settle(s, winners);
      assert.deepEqual(s.players.map(p => p.stack), expectedStacks);
      contested++;
    }
    assert.equal(s.stage, 'complete');
    assert.equal(s.reports.at(-1).rows.reduce((a,r) => a + r.net, 0), 0);
    assert.equal(sum(s.players.map(p => p.stack)), sum(stacks));
    conserved(s);
  }
  t.diagnostic(handCount + ' 手牌，' + actions + ' 次行动，' + contested + ' 次摊牌结算');
});

test('翻牌后短码首注只允许未行动者完整加注，已过牌者面对不足额下注只能跟或弃', () => {
  const s = table([1000,1000,130,1000]);
  for (const action of ['call','call','call','check']) act(s, action);
  assert.deepEqual([s.stage,s.actor], ['flop',1]);
  act(s, 'check');
  act(s, 'allin');
  assert.equal(s.high, 30);
  assert.equal(s.lastRaise, 100);
  assert.ok(Rules.legal(s).canRaise);
  assert.equal(Rules.legal(s).min, 130);
  act(s, 'call');
  act(s, 'call');
  assert.equal(s.actor, 1);
  assert.ok(!Rules.legal(s).canRaise);
  assert.ok(Rules.legal(s).canCall);
  act(s, 'call');
  assert.equal(s.stage, 'turn');
});

test('关闭前注同步后升盲保持每人前注金额，常规赛计时不触发等级提升', () => {
  const clock = Clock.create(100);
  const s = table(undefined, { ante: 3, scaleAnte: false });
  act(s, 'fold');
  act(s, 'fold');
  Rules.next(s, 2);
  assert.deepEqual([s.sb,s.bb,s.ante], [100,200,3]);
  assert.equal(Clock.level(clock, { ...standard, mode: 'regular' }, 9000000), 1);
});

test('导入拒绝损坏的游戏与撤销快照，原会话仍可继续', () => {
  const session = Store.create(table(), 1000);
  savedAction(session, 'call');
  const encoded = Store.encode(session, 'light', 3400);
  const broken = JSON.parse(encoded);
  broken.game.players[0].stack += 1;
  assert.throws(() => Store.decode(JSON.stringify(broken)), /[\u3400-\u9fff]/);
  const badFrame = JSON.parse(encoded);
  badFrame.undo[0].logCount = 999999;
  assert.throws(() => Store.decode(JSON.stringify(badFrame)), /[\u3400-\u9fff]/);
  assert.equal(Store.encode(session, 'light', 3400), encoded);
  savedAction(session, 'call');
  conserved(session.game);
});

test('小数升盲倍率按精确十进制取整，百分之零点五的 100 大盲升至 101', () => {
  const s = table(undefined, { multiplier: 1.005 });
  act(s, 'fold');
  act(s, 'fold');
  Rules.next(s, 2);
  assert.equal(s.bb, 101);
  conserved(s);
});

test('未完成的摊牌选择可存取，可撤销，非法边池资格不能进入存档', () => {
  const s = Store.create(sidePotExample(), 1000);
  Store.commit(s, '选择底池赢家', next => { next.winners = [[0],[],[3]]; });
  const encoded = Store.encode(s, 'light', 1000);
  const decoded = Store.decode(encoded).session;
  assert.deepEqual(decoded.game.winners, [[0],[],[3]]);
  const invalid = JSON.parse(encoded);
  for (const choices of [[], [[0],[0],[3]], [[0,0],[],[3]]]) {
    invalid.game.winners = choices;
    assert.throws(() => Store.decode(JSON.stringify(invalid)), /[\u3400-\u9fff]/);
  }
  Store.undo(decoded);
  assert.equal(decoded.game.winners, undefined);
});
