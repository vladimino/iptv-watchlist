"""usage: python3 metrics.py preds.json  where preds.json = {"truth":{filmId:rating},"models":{name:{filmId:[rating,p4|null]}},"weights":{rating:weight}?}"""
import json,sys,numpy as np
def ranks(x):
    o=np.argsort(x,kind='mergesort');r=np.empty(len(x));s=x[o];i=0
    while i<len(x):
        j=i
        while j+1<len(x) and s[j+1]==s[i]: j+=1
        r[o[i:j+1]]=(i+j)/2;i=j+1
    return r
def spearman(p,a):
    if np.ptp(p)==0 or np.ptp(a)==0: return 0.0
    return float(np.corrcoef(ranks(p),ranks(a))[0,1])
def pairacc(p,a):
    da=np.sign(a[:,None]-a[None,:]);dp=np.sign(p[:,None]-p[None,:]);m=da>0
    return float(((dp[m]>0)+0.5*(dp[m]==0)).mean())
def top(p,a,k):
    # expected share of actual 4+ among the k highest, ties broken at random
    thr=np.sort(p)[::-1][k-1];hi=p>thr;tie=p==thr;n=k-hi.sum()
    return float(((a[hi]>=4).sum()+n*(a[tie]>=4).mean())/k)
def mets(p,a,w,k):
    return np.array([np.abs(p-a).mean(),float((w*np.abs(p-a)).sum()/w.sum()),spearman(p,a),pairacc(p,a),top(p,a,k)])
NAMES=['MAE','MAE_pop','spearman','pairs','top4+']
def run(d,B=2000,seed=1):
    ids=[i for i in d['truth'] if all(i in m for m in d['models'].values())]
    a=np.array([d['truth'][i] for i in ids],float);n=len(a);k=20 if n>=100 else max(1,n//5)
    wm=d.get('weights') or {};w=np.array([float(wm.get(str(float(x)),1)) for x in a])
    preds={m:np.array([v[i][0] for i in ids],float) for m,v in d['models'].items()}
    for m,v in d['models'].items():
        if all(v[i][1] is not None for i in ids):  # half-star ties broken by P(4+)
            preds[m+'+p4']=preds[m]+0.4*np.array([v[i][1] for i in ids],float)/1.0
    for name,c in [('const3.5',3.5),('const4.0',4.0),('const_train_mean',d.get('trainMean',3.81))]: preds[name]=np.full(n,c)
    rng=np.random.default_rng(seed);dist=d['dist'];vals=np.array([float(x) for x in dist]);pr=np.array(list(dist.values()),float);pr/=pr.sum()
    draws=[rng.choice(vals,n,p=pr) for _ in range(B)]
    idx=rng.integers(0,n,(B,n))
    boot={m:np.array([mets(p[b],a[b],w[b],k) for b in idx]) for m,p in preds.items()}
    boot['random_draw']=np.array([mets(draws[t][b],a[b],w[b],k) for t,b in enumerate(idx)])
    point={m:mets(p,a,w,k) for m,p in preds.items()};point['random_draw']=np.mean([mets(x,a,w,k) for x in draws],0)
    for m in point:
        if m.endswith('+p4'): point[m][:2]=point[m[:-3]][:2];boot[m][:,:2]=boot[m[:-3]][:,:2]
    print(f'n={n} k={k} share4+={np.mean(a>=4):.2f}')
    for m in point:
        lo,hi=np.percentile(boot[m],[2.5,97.5],axis=0)
        print(f'{m:22s}'+'  '.join(f'{NAMES[j]} {point[m][j]:.3f} [{lo[j]:.2f},{hi[j]:.2f}]' for j in range(5)))
    ms=list(d['models'])
    print('paired differences (model - reference), 95% CI')
    for m in ms+[x+'+p4' for x in ms if x+'+p4' in preds]:
        for ref in ['const4.0','random_draw']+([ms[0]] if m!=ms[0] else []):
            df=boot[m]-boot[ref];lo,hi=np.percentile(df,[2.5,97.5],axis=0)
            print(f'  {m} - {ref}: '+'  '.join(f'{NAMES[j]} {point[m][j]-point[ref][j]:+.3f} [{lo[j]:+.2f},{hi[j]:+.2f}]' for j in [0,2,3,4]))
if __name__=='__main__': run(json.load(open(sys.argv[1])))
