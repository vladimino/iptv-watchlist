exec(open('model.py').read())
B=json.load(open('best.json'));p,fs=B['p'],B['fs']
prof=json.load(open('profile.txt'))
skips=[re.sub(r' \(\d{4}\)','',x.split(' — ')[0]).lower() for x in prof['hardSkips'] if 'conscious skip' in x] if (re:=__import__('re')) else []
def rules(r,v):
    why=[];kw=r['kw'];y=r['y'] or 2005
    names={(r['t'] or '').lower(),*[(a or '').lower() for a in (r.get('aliases') or '').split(' || ')]}
    if names&set(skips): v=min(v,2.5);why.append('осознанный пропуск')
    if 'black and white' in kw: v=min(v,2.75);why.append('ч/б')
    if 'silent film' in kw: v=min(v,2.75);why.append('немое')
    if y<1985: v-=0.4;why.append('до 1985')
    if 'musical' in kw: v-=0.4;why.append('мюзикл')
    if any(k in kw for k in ['slapstick comedy','slapstick','gross out humor','gross-out comedy','gross out comedy']): v-=0.3;why.append('slapstick/gross-out')
    return v,why
# rules on out-of-fold training predictions
m,oof=cv(p,fs,seeds=(11,));y=np.array([float(r['a']) for r in train])
ro=np.array([rules(r,v)[0] for r,v in zip(train,oof)])
print('CV rules: n touched',sum(1 for r,v in zip(train,oof) if rules(r,v)[1]),'pairs',round(pairacc(oof,y),4),'->',round(pairacc(ro,y),4),'MAE',round(np.abs(oof-y).mean(),4),'->',round(np.abs(ro-y).mean(),4))
# holdout
hr=[byf[i] for i in HOLD];a=np.array([f['rating'] for f in s['films']]);wt=np.array([s['weights'][str(f['rating'])] for f in s['films']])
hc={r['coll_'] for r in hr if r['coll_']}
full,w=fit(train,p,SETS[fs]);fit_=full(hr)
noser,_=fit([r for r in train if r['coll_'] not in hc],p,SETS[fs])
old,_=fit(train,BASE,SETS['old'])
tm,_=fit(train,BASE,[0,1,4])
preds={'old_free':old(hr),'tmdb_only':tm(hr),'fitted':fit_,'fitted+rules':np.array([rules(r,v)[0] for r,v in zip(hr,fit_)]),'fitted_no_series':noser(hr),'const4.0':np.full(100,4.0),'const3.5':np.full(100,3.5)}
preds['fitted_half_stars']=np.round(preds['fitted+rules']*2)/2
rng=np.random.default_rng(1);idx=rng.integers(0,100,(4000,100))
dist=np.array([float(r['a']) for r in train]);draws=[rng.choice(dist,100) for _ in range(4000)]
boot={k:np.array([mets(v[i],a[i],wt[i],20) for i in idx]) for k,v in preds.items()};boot['random']=np.array([mets(d[i],a[i],wt[i],20) for d,i in zip(draws,idx)])
pt={k:mets(v,a,wt,20) for k,v in preds.items()};pt['random']=np.mean([mets(d,a,wt,20) for d in draws],0)
for k in pt:
    lo,hi=np.percentile(boot[k],[2.5,97.5],axis=0);print(f'{k:18s}'+'  '.join(f'{NAMES[j]} {pt[k][j]:.3f} [{lo[j]:.2f},{hi[j]:.2f}]' for j in range(5)))
for k in ['fitted','fitted+rules']:
    for ref in ['old_free','tmdb_only','const4.0','random']:
        d=boot[k]-boot[ref];lo,hi=np.percentile(d,[2.5,97.5],axis=0)
        print(k,'-',ref,'  '.join(f'{NAMES[j]} {pt[k][j]-pt[ref][j]:+.3f} [{lo[j]:+.3f},{hi[j]:+.3f}]' for j in range(5)))
# production view: all ratings
allr=[r for r in rows if float(r['a'])>=0.5]
f,w=fit(allr,p,SETS[fs]);print('weights',{NM[c]:round(float(v),2) for c,v in zip(SETS[fs],w)})
fo,_=fit(allr,BASE,SETS['old'])
pool=[r for r in D['info'] if r['f'] not in set(D['seen']) and r['f'] in D['air'] and D['air'][r['f']]['nxt'] and r['f'] not in byf]
def score(rs):
    v=f(rs);return [(rules(r,x),r,x) for r,x in zip(rs,v)]
res=sorted(score(pool),key=lambda t:-t[0][0])
oldrank={r['f']:i+1 for i,(v,r) in enumerate(sorted(zip(fo(pool),pool),key=lambda t:-t[0]))}
print('unseen future airing',len(pool),'share>=4:',sum(t[0][0]>=4 for t in res))
def name(r):
    ru=r.get('ru');return f"{ru+' / ' if ru and ru!=r['t'] else ''}{r['t']} ({r['y']})"
for i,((v,why),r,_) in enumerate(res[:20]):
    t=r['t_'];print(i+1,name(r),round(v,2),f"TMDB {t.get('va')}/{t.get('vc')}",'было',r['pr'],'старая№',oldrank[r['f']],r.get('cc'),why)
rank={r['f']:i+1 for i,(_,r,_) in enumerate(res)}
print('complaints')
fc=f([inf[i] for i in D['named'] if i in inf]);oc=fo([inf[i] for i in D['named'] if i in inf])
for r,v,o in zip([inf[i] for i in D['named'] if i in inf],fc,oc):
    nv,why=rules(r,v);higher=sum(1 for t in res if t[0][0]>nv)
    print(name(r),'new',round(nv,2),'fit',round(float(v),2),'old_free',round(float(o),2),'site',r['pr'],why,'выше из эфира',higher,'/',len(pool),'rated' if r['f'] in byf else '')
oldtop=sorted(zip(fo(pool),[r['f'] for r in pool]),reverse=True)[:20]
print('old top20 moved to',[(name(inf[i]),rank[i]) for _,i in oldtop])
