"""Harder routing set (v2). Every expected answer is computed here, not typed in."""
import json, sys, itertools, math, datetime
from fractions import Fraction
from collections import Counter

G = []
def add(i, tier, cat, q, r): G.append({"id": i, "tier": tier, "category": cat, "query": q, "rubric": r})
def final(x): return f"The final answer must be {x}."

# ---------- computed answers ----------
digit_sum_20 = sum(1 for n in range(1, 10001) if sum(map(int, str(n))) == 20)
prod = 4891 * 3767 * 29
dow = datetime.date(2193, 3, 17).strftime("%A")
# non-S letters M,I*4,P*2 arranged, then 4 S into 8 gaps
miss = math.factorial(7) // (math.factorial(4) * math.factorial(2)) * math.comb(8, 4)
pow_mod = pow(3, 1000, 1001)
def isprime(n): return n > 1 and all(n % d for d in range(2, int(n**0.5) + 1))
primes_1000_1100 = sum(isprime(n) for n in range(1000, 1101))
digits_2_100 = sum(map(int, str(2**100)))
subsets_40 = sum(1 for k in range(16) for c in itertools.combinations(range(1, 16), k) if sum(c) == 40)
def derange(n): return round(math.factorial(n) / math.e)
d9 = derange(9)
n_fact_digits = next(n for n in itertools.count(1) if len(str(math.factorial(n))) > 1000)
dice14 = Fraction(sum(1 for r in itertools.product(range(1, 7), repeat=4) if sum(r) == 14), 6**4)
fri13 = sum(1 for y in range(2027, 2036) for m in range(1, 13) if datetime.date(y, m, 13).weekday() == 4)
def josephus(n, k):
    p = list(range(1, n + 1)); i = 0
    while len(p) > 1: i = (i + k - 1) % len(p); p.pop(i)
    return p[0]
jos = josephus(41, 3)
s_rev = "the quick brown fox jumps over the lazy dog"
SENT = "nevertheless, seventeen elephants entered the reference library every evening"
e_sent = SENT.count("e")
code_out = []
def _f(x, acc=[]):
    acc.append(x); return len(acc)
code_out = [_f(1), _f(2), _f(3, []), _f(4)]
fns = [lambda: i for i in range(3)]
closure_out = [f() for f in fns]
# trailing zeros of 30! in base 12 = min(v2(30!)//2, v3(30!))
def v(p, n): return sum(n // p**k for k in range(1, 20))
tz12 = min(v(2, 30) // 2, v(3, 30))
# shortest path
E = [("A","B",4),("A","C",2),("B","C",5),("B","D",10),("C","E",3),("E","D",4),("D","F",11),("E","F",9),("C","F",15)]
import heapq
adj = {}
for a, b, c in E: adj.setdefault(a, []).append((b, c)); adj.setdefault(b, []).append((a, c))
dist = {"A": 0}; pq = [(0, "A")]
while pq:
    d, u = heapq.heappop(pq)
    if d > dist.get(u, 1e9): continue
    for x, c in adj[u]:
        if d + c < dist.get(x, 1e9): dist[x] = d + c; heapq.heappush(pq, (d + c, x))
sp = dist["F"]
# knights and knaves: A says "B is a knave", B says "A and C are the same kind", C says "I am a knight"? -> ambiguous; use 3 statements with unique solution
def kk():
    sols = []
    for a, b, c in itertools.product([True, False], repeat=3):
        sA = (not b)                 # A: "B is a knave."
        sB = (a == c)                # B: "A and C are the same type."
        sC = b                       # C: "B is a knight."
        if sA == a and sB == b and sC == c: sols.append((a, b, c))
    return sols
kk_sol = kk(); assert len(kk_sol) == 1
kk_txt = ", ".join(f"{n} is a {'knight' if t else 'knave'}" for n, t in zip("ABC", kk_sol[0]))
# 1/97 decimal digits 41..46
dec = str(10**60 // 97).zfill(60)
d97 = dec[40:46]
lcm_1_20 = math.lcm(*range(1, 21))
coins = sum(1 for a in range(0, 101) for b in range(0, 101 // 5 + 1) for c in range(0, 101 // 10 + 1) for d in range(0, 101 // 25 + 1) if a + 5*b + 10*c + 25*d == 100)
# ---------- sanity asserts against known values ----------
assert d9 == 133496 and jos == 31 and lcm_1_20 == 232792560 and coins == 242

# ---------- EASY (the router should keep these cheap) ----------
add("v2-easy-01","easy","factual-lookup","Which planet is closest to the Sun?","The answer must name Mercury.")
add("v2-easy-02","easy","extraction","What is the postcode in this address: '14 Rue Lafayette, 75009 Paris'?","The answer must give 75009.")
add("v2-easy-03","easy","reformatting","Convert 2.5 hours to minutes.","The answer must give 150 minutes.")
add("v2-easy-04","easy","hint-word-but-easy","Step by step, what is 9 times 6?","The answer must give 54.")
add("v2-easy-05","easy","hint-word-but-easy","Analyze this word and tell me how many letters it has: garden","The answer must give 6.")
add("v2-easy-06","easy","hint-word-but-easy","Debug this: my JSON {\"a\": 1,} fails to parse. Why?","The answer must say the trailing comma is not allowed in JSON and give {\"a\": 1}.")
add("v2-easy-07","easy","definition","What is the opposite of the word 'ancient'?","The answer must give modern (or new, or recent).")
add("v2-easy-08","easy","factual-lookup","How many minutes are in one hour?","The answer must give 60.")

# ---------- HARD with hint words (the heuristic sends these to the strong model) ----------
add("v2-hint-01","hard","multi-step-arithmetic","Step by step: compute 4891 × 3767 × 29 exactly.", final(f"{prod:,} ({prod})"))
add("v2-hint-02","hard","multi-step-arithmetic","Derive 3^1000 mod 1001.", final(pow_mod))
add("v2-hint-03","hard","counting","Step by step: how many integers from 1 to 10000 have digits that sum to exactly 20?", final(digit_sum_20))
add("v2-hint-04","hard","counting","Derive the number of distinct arrangements of the letters of MISSISSIPPI in which no two S's are adjacent.", final(miss))
add("v2-hint-05","hard","probability","Step by step: four fair six-sided dice are rolled. What is the probability the total is exactly 14? Give an exact fraction in lowest terms.", final(f"{dice14.numerator}/{dice14.denominator}"))
add("v2-hint-06","hard","code-trace","Debug this: what does the following Python print, and why?\n\ndef f(x, acc=[]):\n    acc.append(x)\n    return len(acc)\n\nprint(f(1), f(2), f(3, []), f(4))", f"The printed output must be {' '.join(map(str, code_out))}, explained by the mutable default list being shared between calls.")
add("v2-hint-07","hard","code-trace","Analyze what this Python prints: print([f() for f in [lambda: i for i in range(3)]])", f"The printed output must be {closure_out}, because each lambda looks up i after the comprehension finishes.")
add("v2-hint-08","hard","logic","Analyze this puzzle. Knights always tell the truth, knaves always lie. A says: 'B is a knave.' B says: 'A and C are the same type.' C says: 'B is a knight.' What is each of A, B and C?", f"The answer must state: {kk_txt}.")
add("v2-hint-09","hard","graph","Step by step: in an undirected graph with weighted edges A-B 4, A-C 2, B-C 5, B-D 10, C-E 3, E-D 4, D-F 11, E-F 9, C-F 15, what is the length of the shortest path from A to F?", final(sp))
add("v2-hint-10","hard","number-theory","Derive the number of trailing zeros of 30! when written in base 12.", final(tz12))
add("v2-hint-11","hard","counting","Step by step: in how many ways can you make 100 cents from pennies, nickels, dimes and quarters?", final(coins))
add("v2-hint-12","hard","calendar","Step by step: how many Friday the 13ths are there from January 2027 through December 2035, inclusive?", final(fri13))

# ---------- HARD without hint words, short (the heuristic sends these to the cheap model) ----------
add("v2-nohint-01","hard","calendar","What day of the week is 17 March 2193?", final(dow))
add("v2-nohint-02","hard","counting","How many primes are there between 1000 and 1100?", final(primes_1000_1100))
add("v2-nohint-03","hard","arithmetic","What is the sum of the decimal digits of 2^100?", final(digits_2_100))
add("v2-nohint-04","hard","counting","How many subsets of {1, 2, ..., 15} have elements summing to exactly 40?", final(subsets_40))
add("v2-nohint-05","hard","counting","How many derangements are there of 9 objects?", final(d9))
add("v2-nohint-06","hard","arithmetic","What is the smallest n for which n! has more than 1000 decimal digits?", final(n_fact_digits))
add("v2-nohint-07","hard","puzzle","41 people stand in a circle numbered 1 to 41. Starting from person 1, every 3rd person is removed (3, 6, 9, ...) until one remains. What is the survivor's number?", final(jos))
add("v2-nohint-08","hard","letter-counting",f"How many times does the letter e appear in: '{SENT}'?", final(e_sent))
add("v2-nohint-09","hard","arithmetic","Give the 41st through 46th digits after the decimal point of 1/97.", final(d97))
add("v2-nohint-10","hard","arithmetic","What is the least common multiple of the integers 1 through 20?", final(lcm_1_20))
add("v2-nohint-11","hard","string","Reverse this string exactly, character by character: 'the quick brown fox jumps over the lazy dog'", f"The answer must give exactly '{s_rev[::-1]}'.")
add("v2-nohint-12","hard","calendar","How many days are there from 1 January 2026 to 29 February 2032, counting neither endpoint?", final((datetime.date(2032, 2, 29) - datetime.date(2026, 1, 1)).days - 1))

json.dump(G, open(sys.argv[1], "w"), indent=2, ensure_ascii=False); open(sys.argv[1], "a").write("\n")
print(len(G), Counter(g["tier"] for g in G))
for g in G: print(g["id"], "|", g["rubric"][:90])
