"""Run against the published draw snapshot. Never writes any research records."""
import argparse
import json
import random
import sys
from statistics import mean, pstdev
from update_data import PUBLIC, DATA

sys.path.insert(0, str(PUBLIC))
from coverage_v5 import COMPOUND, VERSION, LEGACY, RANDOM, replay, summarize, core, evaluate


def random_controls(draws, count=100):
    """Independent seeded, disjoint 3-single controls, with the same fixed budget."""
    rates = []
    recovery = []
    for seed in range(count):
        rng = random.Random(seed)
        wins = recovered = 0
        for draw in draws:
            red = rng.sample(range(1, 34), 18)
            blue = rng.sample(range(1, 17), 3)
            tickets = [dict(redBalls=red[6*j:6*j+6], blueBalls=[blue[j]]) for j in range(3)]
            result = core.build_server_settlement(draw, tickets)
            tiers = result['tierCounts']
            wins += int(any(tiers.values()))
            recovered += int(result['simulatedPrizeAmount'] >= 6 or bool(tiers['first'] + tiers['second']))
        rates.append(wins / len(draws))
        recovery.append(recovered / len(draws))
    return dict(seeds=count, meanHit=mean(rates), stdHit=pstdev(rates), meanRecovery=mean(recovery))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--size', type=int, default=1200)
    parser.add_argument('--as-of')
    args = parser.parse_args()
    data = json.loads(DATA.read_text(encoding='utf-8'))
    draws = [core.SsqDraw(**d) for d in data['draws'] if not args.as_of or d['issue'] <= args.as_of]
    if args.as_of and (not draws or draws[0].issue != args.as_of):
        parser.error('unknown cutoff issue')
    rows = replay(draws, args.size)
    print('Newest / oldest', rows[0]['issue'], rows[-1]['issue'])
    for n in sorted({10, 30, 60, 100, 360, args.size}):
        if n > args.size:
            continue
        for model in (LEGACY, COMPOUND, VERSION, RANDOM):
            stats = summarize([r[model] for r in rows[:n]])
            print(model, json.dumps(stats), flush=True)
    if args.size >= 360 and data['latestIssue'] == draws[0].issue and data['defaultEvaluation'].get('evaluationVersion') == COMPOUND:
        assert evaluate(draws, rows=rows) == data['defaultEvaluation'], 'published replay mismatch'
    print('Disjoint controls', random_controls(draws[:args.size]))


if __name__ == '__main__':
    main()
