exec(open('final.py').read().split('# rules on out-of-fold')[0])
def stops(r,v):
    n={(r['t'] or '').lower(),*[(a or '').lower() for a in (r.get('aliases') or '').split(' || ')]}
    if n&set(skips): return min(v,2.5)
    if {'black and white','silent film'}&set(r['kw']): return min(v,2.75)
    return v
print('holdout films touched by stops:',[byf[i]['t'] for i in HOLD if stops(byf[i],9)!=9])
_,oof=cv(p,fs,seeds=(11,));y=np.array([float(r['a']) for r in train])
o=np.array([stops(r,v) for r,v in zip(train,oof)]);print('CV pairs',round(pairacc(oof,y),4),'->',round(pairacc(o,y),4),'skip-list in train',sum(stops(r,9)==2.5 for r in train))
allr=[r for r in rows if float(r['a'])>=0.5];f,_=fit(allr,p,SETS[fs])
pool=[r for r in D['info'] if r['f'] not in set(D['seen']) and r['f'] in D['air'] and D['air'][r['f']]['nxt'] and r['f'] not in byf]
res=sorted([(stops(r,v),r) for r,v in zip(pool,f(pool))],key=lambda t:-t[0])
for i,(v,r) in enumerate(res[:20]): print(i+1,r.get('ru') or r['t'],r['y'],round(float(v),2),end='; ')
print()
for i in D['named']:
    r=inf[i];v=stops(r,f([r])[0]);print(r['t'],round(float(v),2),sum(t[0]>v for t in res),end='; ')
json.dump({r['f']:float(v) for v,r in res},open('unseen_scores.json','w'))
