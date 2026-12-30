# person id -> real name and a merge key (the same human appears under a slug id and a numeric TMDB id)
import json,re,sys,time,unicodedata,urllib.request,urllib.error,collections
from concurrent.futures import ThreadPoolExecutor
D=json.load(open('data.json'));s=json.load(open('sample100.json'))
H=[f['filmId'] for f in s['films']]
# D1 is not reachable now: the holdout credits are in data.json; their billing order is recovered from the earlier inputs.json
old={f['filmId']:f['metadata'] for f in json.load(open('llm/inputs_numeric.json'))['films']}
slug=lambda p:' '.join(w.capitalize() for w in p.split('/')[-1].split('-'))
extra={}
for f in H:
    cr=D['cred'].get(f,[]);out=[]
    for role,k in (('director','directors'),('actor','actors')):
        for n in old[f][k]:
            m=[p for r,p in cr if r==role and slug(p)==n];assert m,(f,n)
            out.append((role,m[0]))
    extra[f]=out
ids={p for v in D['cred'].values() for _,p in v}
def get(k):
    for a in range(5):
        try: return k,json.load(urllib.request.urlopen(urllib.request.Request('https://api.themoviedb.org/3/person/'+k,headers={'Authorization':'Bearer proxy-injected','User-Agent':'eval-client'}),timeout=30))['name']
        except urllib.error.HTTPError as e:
            if e.code==404: return k,None
            time.sleep(2*(a+1))
        except Exception: time.sleep(2*(a+1))
    return k,None
num=sorted({p.split('/')[-1] for p in ids if p.split('/')[-1].isdigit()})
with ThreadPoolExecutor(12) as ex: T=dict(ex.map(get,num))
def key(n): return re.sub(r'[^\w]','',''.join(c for c in unicodedata.normalize('NFKD',n.lower()) if not unicodedata.combining(c)))
name={};
for p in ids:
    k=p.split('/')[-1]
    if k.isdigit(): name[p]=T.get(k)
pretty={key(n):n for n in name.values() if n}
for p in ids:
    k=p.split('/')[-1]
    if not k.isdigit():
        g=' '.join(w.capitalize() for w in re.sub(r'-\d{1,2}$','',k).split('-'));name[p]=pretty.get(key(g),g)
K={p:key(n) for p,n in name.items() if n}
g=collections.defaultdict(set)
for p,k in K.items(): g[k].add('num' if p.split('/')[-1].isdigit() else 'slug')
print('persons',len(ids),'numeric',len(num),'unresolved',sum(not name[p] for p in ids),'humans split over both id kinds',sum(len(v)>1 for v in g.values()))
json.dump({'name':name,'key':K,'extra':extra},open('names.json','w'),ensure_ascii=False)
