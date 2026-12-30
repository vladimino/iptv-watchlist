import json,sys,time,urllib.request,urllib.error,collections
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0,'.'); from d1 import d1
rows=json.load(open('rated.json'))
prof=open('profile.txt').read()
run=d1("select programme_run_id p from published_epg_authority")[0]['p']; now=int(time.time()*1000)
sh=d1(f"select coalesce(canonical_film_id,film_id) f,min(case when start_ms>={now} then start_ms end) nxt,group_concat(distinct channel) ch,max(coalesce(end_ms,start_ms)) last from published_epg_show where programme_run_id='{run}' group by 1")
red={r['from_id']:r['to_film_id'] for r in d1("select from_id,to_film_id from film_redirect")}
air={red.get(r['f'],r['f']):r for r in sh if r['f'] and (r['last'] or 0)>=now}
seen={r['film_id'] for r in d1("select distinct film_id from personal_fact where value is not null and value>0 and kind in ('rating','watched')")}
named=[]  # ad-hoc film ids to inspect; keep owner-specific ids out of Git
ids=list(dict.fromkeys([f for f in air if f not in seen]+named))
Q=lambda l:','.join("'"+x.replace("'","''")+"'" for x in l)
info=[]
for i in range(0,len(ids),200):
    info+=d1(f"""select f.id f,f.original_title t,m.year y,m.runtime rt,m.genres_json g,
     (select value from film_alias a where a.film_id=f.id and a.value glob '*[А-Яа-я]*' limit 1) ru,
     (select value from film_external_id e where e.film_id=f.id and e.scheme='tmdb' and e.conflicting=0 and e.trusted=1 limit 1) x,
     (select group_concat(country_code) from (select country_code from film_production_country c where c.film_id=f.id order by position)) cc,
     (select collection_id from film_tmdb_collection c where c.film_id=f.id) coll,
     (select group_concat(value,' || ') from film_alias al where al.film_id=f.id) aliases,
     v.predicted_rating pr,v.probability_4plus p4
     from film f left join film_metadata m on m.film_id=f.id left join film_prediction_pointer pp on pp.film_id=f.id and pp.state='present' left join film_prediction_version v on v.film_id=f.id and v.version_id=pp.version_id where f.id in ({Q(ids[i:i+200])})""")
cred=collections.defaultdict(list)
for o in range(0,400000,40000):
    q=d1(f"select c.film_id f,c.person_id p,c.role r from film_person_credit c join personal_fact x on x.film_id=c.film_id and x.kind='rating' where x.value is not null and (c.role='director' or c.ordinal<6) order by c.film_id,c.person_id,c.role limit 40000 offset {o}")
    for r in q: cred[r['f']].append((r['r'],r['p']))
    if len(q)<40000: break
for i in range(0,len(ids),200):
    for r in d1(f"select film_id f,person_id p,role r from film_person_credit where film_id in ({Q(ids[i:i+200])}) and (role='director' or ordinal<6)"): cred[r['f']].append((r['r'],r['p']))
def get(x):
    for a in range(4):
        try:
            d=json.load(urllib.request.urlopen(urllib.request.Request(f"https://api.themoviedb.org/3/movie/{x}?append_to_response=keywords",headers={'Authorization':'Bearer proxy-injected','User-Agent':'eval-client'}),timeout=30))
            return x,{'va':d.get('vote_average'),'vc':d.get('vote_count'),'lang':d.get('original_language'),'coll':(d.get('belongs_to_collection') or {}).get('id'),'kw':[k['name'].lower() for k in (d.get('keywords') or {}).get('keywords',[])],'title':d.get('title')}
        except urllib.error.HTTPError as e:
            if e.code==404: return x,None
            time.sleep(2*(a+1))
        except Exception: time.sleep(2*(a+1))
    return x,'fail'
xs=sorted({r['x'] for r in rows+info if r['x'] and str(r['x']).isdigit()})
with ThreadPoolExecutor(12) as ex: T=dict(ex.map(get,xs))
print('tmdb',len(xs),'fail',sum(v=='fail' for v in T.values()),'none',sum(v is None for v in T.values()))
json.dump({'info':info,'cred':cred,'tmdb':{k:(v if v!='fail' else None) for k,v in T.items()},'air':air,'seen':sorted(seen),'named':named},open('data.json','w'),ensure_ascii=False)
print('unseen airing',len(ids)-len(named),'info',len(info))
