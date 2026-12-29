"""Six-yuan SSQ plans. Replay rows are newest first, training uses older draws only."""
from collections import Counter
import random
from statistics import mean, pstdev

import ssq_core as core

VERSION = 'coverage_v5'
COMPOUND = 'compound_v6'
LEGACY = core.ENSEMBLE_MODEL_VERSION
RANDOM = core.UNIFORM_RANDOM_MODEL_VERSION
DEFAULT_PLAN = dict(singleCount=0, compoundCount=1, redCount=6, blueCount=3,
                    recentWindow=500, modelVersion=COMPOUND)
FOLD = core.SSQ_EVALUATION_SAMPLE_LIMIT
HISTORY = FOLD * core.SSQ_EVALUATION_FOLD_COUNT


def window_scores(draws, window, *, blue):
    """Normalize each exponentially decayed window, then shrink toward equal weights."""
    scores = dict.fromkeys(range(1, 17 if blue else 34), 0.0)
    horizons = sorted({min(window, n) for n in (10, 30, 60, 120, 300, 500)})
    for horizon in horizons:
        freq = Counter()
        for age, draw in enumerate(draws[:horizon]):
            weight = 2 ** (-2 * age / horizon)
            for n in ((draw.blueBall,) if blue else draw.redBalls):
                freq[n] += weight
        peak = max(freq.values())
        for n in scores:
            scores[n] += freq[n] / peak / len(horizons)
    return {n: round(0.5 + 0.5 * score, 6) for n, score in scores.items()}


def red_profile(draws, window):
    counts = Counter(n for d in draws for n in d.redBalls)
    misses = core.omission(draws, range(1, 34), lambda d, n: n in d.redBalls)
    return {n: dict(number=n, color='red', fullCount=counts[n], missCount=misses[n],
                    totalScore=score) for n, score in window_scores(draws, window, blue=False).items()}


def compound_blues(draws, scores):
    # Keep the experiment's seed independent of red sampling and target-issue formatting.
    rng = random.Random(core.stable_seed(f'compound|blue|{draws[0].issue}'))
    return sorted(core.weighted_sample(scores, 3, rng))


def compound_report(draws, anchor, window, rankings):
    scores = window_scores(draws, window, blue=True)
    blues = compound_blues(draws, scores)
    counts = Counter(d.blueBall for d in draws)
    misses = core.omission(draws, range(1, 17), lambda d, n: d.blueBall == n)
    order = sorted(scores, key=lambda n: (-scores[n], n))
    details = {n: dict(number=n, color='blue', totalScore=scores[n], fullCount=counts[n],
                       missCount=misses[n]) for n in scores}
    rankings['blues'] = [dict(details[n], rank=i) for i, n in enumerate(order, start=1)]
    reds = [x for x in anchor['ballDetails'] if x['color'] == 'red']
    return dict(anchor, modelVersion=COMPOUND, blueBalls=blues,
                ballDetails=reds + [details[n] for n in blues],
                note='6 红 3 蓝复式 · 3 注合计 6 元',
                analysisSummary='红球沿用原融合复式，蓝球独立进行多窗口加权抽样。',
                reasons=['红球保留原融合模型的六个号码。',
                         '蓝球按多个时间窗口的衰减频率加权，不重复抽取三个号码。',
                         '单球分表示抽样权重，不代表中奖概率。'])


def shape_penalty(reds):
    # Mild preference only. No shape is rejected.
    odd = sum(n % 2 for n in reds)
    return abs(odd - 3) + abs(sum(reds) - 102) / 24 + core.zone_distribution(reds).count(0)


def spread(draws, anchor, window):
    """Keep one red set and all three blues. Cover 12 more distinct reds."""
    profile = red_profile(draws, window)
    remaining = {n: row['totalScore'] for n, row in profile.items() if n not in anchor['redBalls']}
    rng = random.Random(core.stable_seed(f"{VERSION}|{anchor['targetIssue']}|{window}"))
    blue_details = {x['number']: x for x in anchor['ballDetails'] if x['color'] == 'blue'}
    blues = list(anchor['blueBalls'])
    rng.shuffle(blues)
    tickets = []
    for i, blue in enumerate(blues):
        if i == 0:
            reds = anchor['redBalls']
            details = [x for x in anchor['ballDetails'] if x['color'] == 'red']
            reason = '保留原融合模型的红球，三注分别使用原方案的三个蓝球。'
        else:
            pool = [sorted(core.weighted_sample(remaining, 6, rng)) for _ in range(24)]
            def utility(group):
                return sum(remaining[n] for n in group) - 0.08 * shape_penalty(group)
            reds = max(pool, key=utility)
            for n in reds:
                del remaining[n]
            details = [profile[n] for n in reds]
            reason = '按多窗口指数衰减频率抽样，从 24 组候选中兼顾奇偶、和值和分区。'
        tickets.append(dict(targetIssue=anchor['targetIssue'], sourceIssue=anchor['sourceIssue'],
                            modelVersion=VERSION, redBalls=reds, blueBalls=[blue],
                            note='融合红球 · 保留一组' if not i else '分散红球 · 与其他两注不重复',
                            reasons=[reason, '单球分表示抽样偏好，不代表中奖概率。'],
                            ballDetails=[*details, blue_details[blue]]))
    if len(tickets) != 3 or len(set(blues)) != 3 or len({n for p in tickets for n in p['redBalls']}) != 18:
        raise ValueError('分散方案必须覆盖 18 个红球和 3 个蓝球')
    return tickets


def outcome(actual, tickets):
    settled = core.build_server_settlement(actual, tickets)
    if not settled or settled['betCount'] != 3:
        raise ValueError('每期必须恰好 3 注，共 6 元')
    tiers = settled['tierCounts']
    return dict(reds=[p['redBalls'] for p in tickets],
                blues=sorted(n for p in tickets for n in p['blueBalls']),
                bets=3, red=settled['bestRedHits'], blue=settled['blueHit'],
                won=any(tiers.values()), prize=settled['simulatedPrizeAmount'],
                floating=tiers['first'] + tiers['second'], lucky=tiers.get('lucky', 0))


def legacy_weights(rows):
    """Preserve v4's original training objective including its historical prize proxy."""
    scores = []
    for model in core.MODEL_CONFIGS:
        folds = []
        for start in range(0, HISTORY, FOLD):
            part = [r[model] for r in rows[start:start + FOLD]]
            report = dict(averageBestRedHits=round(mean(x['red'] for x in part), 4),
                          blueHitRate=round(mean(x['blue'] for x in part), 4),
                          atLeastThreeRedRate=round(mean(x['red'] >= 3 for x in part), 4),
                          prizeHitRate=round(mean(x['prize'] > 5 * x['lucky'] for x in part), 4))
            folds.append(core.ssq_fold_selection_score(report))
        score = max(0, mean(folds) - 0.25 * pstdev(folds))
        scores.append(dict(version=model, selectionScore=round(score, 2)))
    return core.compute_fusion_weights(scores)


def replay(draws, size, window=500):
    if size < 1 or len(draws) < size + HISTORY + 30:
        raise ValueError('回测需要足够的历史期次')
    if any(a.issue <= b.issue for a, b in zip(draws, draws[1:])):
        raise ValueError('开奖必须按期号倒序且不可重复')
    rows = []
    for i in reversed(range(size + HISTORY)):
        train, actual = draws[i + 1:], draws[i]
        analysis = core.analyze(train, window)
        def predict(model, weights=None):
            return core.recommend(train, 0, 1, 6, 3, analysis, model, window, weights)
        row = {'issue': actual.issue}
        for model in core.MODEL_CONFIGS:
            row[model] = outcome(actual, predict(model))
        if i < size:
            anchor = predict(LEGACY, legacy_weights(rows[:HISTORY]))
            row[LEGACY] = outcome(actual, anchor)
            blues = compound_blues(train, window_scores(train, window, blue=True))
            row[COMPOUND] = outcome(actual, [dict(redBalls=anchor[0]['redBalls'], blueBalls=blues)])
            row[VERSION] = outcome(actual, spread(train, anchor[0], window))
            row[RANDOM] = outcome(actual, predict(RANDOM))
        rows.insert(0, row)
    return rows[:size]


def summarize(values):
    size = len(values)
    streak = longest = 0
    for x in values:
        streak = 0 if x['won'] else streak + 1
        longest = max(streak, longest)
    wins = sum(x['won'] for x in values)
    recovered = sum(bool(x['floating']) or x['prize'] >= 6 for x in values)
    prize = sum(x['prize'] for x in values)
    return dict(issueCount=size, wins=wins, prizeHitRate=wins / size,
                recovered=recovered, recoveryRate=recovered / size, longestMiss=longest,
                averageBestRedHits=mean(x['red'] for x in values),
                blueHitRate=mean(x['blue'] for x in values),
                atLeastThreeRedRate=mean(x['red'] >= 3 for x in values),
                atLeastFourRedRate=mean(x['red'] >= 4 for x in values),
                floating=sum(x['floating'] for x in values), lucky=sum(x['lucky'] for x in values),
                investedAmount=6 * size, simulatedPrizeAmount=prize, roi=prize / (6 * size) - 1)


def evaluate(draws, window=500, rows=None):
    rows = (rows if rows is not None else replay(draws, HISTORY, window))[:HISTORY]
    reports = []
    for model in (COMPOUND, LEGACY, VERSION, RANDOM, *core.MODEL_CONFIGS):
        values = [r[model] for r in rows]
        folds = [summarize(values[i:i + FOLD]) for i in range(0, HISTORY, FOLD)]
        # Reward observed wins and covering cost, discount unstable folds.
        scores = [100 * (0.5 * r['prizeHitRate'] + 0.3 * r['recoveryRate']
                         + 0.2 * r['atLeastThreeRedRate']) for r in folds]
        reports.append(dict(version=model, **summarize(values), foldReports=folds,
                            selectionScore=round(max(0, mean(scores) - 0.25 * pstdev(scores)), 2),
                            recent=[summarize(values[:n]) for n in (10, 30, 60, 100)]))
    return dict(evaluationVersion=COMPOUND, latestIssue=draws[0].issue, recentWindow=window,
                foldCount=len(folds), sampleLimit=FOLD, legacyWeights=legacy_weights(rows),
                modelReports=reports, recommendedModelVersion=COMPOUND)
