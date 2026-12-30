import json,math,collections,sys,itertools,numpy as np
sys.path.insert(0,'.'); from metrics import mets,NAMES,pairacc,spearman
D=json.load(open('data.json'));rows=json.load(open('rated.json'));s=json.load(open('sample100.json'))
T=D['tmdb'];cred=D['cred']
HOLD=[f['filmId'] for f in s['films']];H=set(HOLD)
for r in rows+D['info']:
    t=T.get(r['x']) or {}
    r['t_']=t;r['coll_']=t.get('coll') or r.get('coll');r['kw']=t.get('kw') or [];r['gs']=json.loads(r['g'] or '[]')
byf={r['f']:r for r in rows};inf={r['f']:r for r in D['info']}
train=[r for r in rows if r['f'] not in H and float(r['a'])>=0.5]
def keys(r):
    cr=cred.get(r['f'],[])
    out={'g':r['gs'],'director':[p for k,p in cr if k=='director'],'actor':[p for k,p in cr if k=='actor'],
         'c':[(r['cc'] or '?').split(',')[0]],'l':[r['t_'].get('lang')],'d':[(r['y'] or 0)//10],'kw':r['kw']}
    return {g:[k for k in v if k is not None] for g,v in out.items()}
def stats(tr):
    mu=np.mean([float(r['a']) for r in tr]);S=collections.defaultdict(lambda:[0.,0]);SE=collections.defaultdict(list)
    for r in tr:
        d=float(r['a'])-mu
        for g,v in keys(r).items():
            for k in v: S[g,k][0]+=d;S[g,k][1]+=1
        if r['coll_']: SE[r['coll_']].append((r['f'],r['y'] or 2005,d))
    C=np.mean([r['t_']['va'] for r in tr if r['t_'].get('vc')])
    return mu,S,SE,C
def feats(r,st,p,loo):
    mu,S,SE,C=st;own=float(r['a'])-mu if loo else 0
    t=r['t_'];vc=t.get('vc') or 0;va=t.get('va') if vc else None;y=r['y'] or 2005
    sh=((vc*va if va else 0)+p['m']*p['prior'])/(vc+p['m']) if vc+p['m'] else p['prior']
    f=[1,(va-6.3) if va else 0,sh-6.3,(sh-6.3)**2,math.log10(1+vc)-3,y/10-200,(r['rt'] or 105)/60-1.75,
       float(y<1985),float('black and white' in r['kw']),float('musical' in r['kw']),float((t.get('lang') or 'en')!='en'),float('Мультфильм' in r['gs'])]
    K=keys(r)
    for g in ['g','director','actor','c','l','d','kw']:
        vals=[]
        for k in K[g]:
            su,n=S.get((g,k),(0,0))
            if loo: su-=own;n-=1
            if n>0: vals.append(su/(n+p['k']))
        f.append(np.mean(vals) if vals else 0)
    # franchise: other parts only, weighted by closeness in time, shrunk and capped
    num=den=0.
    for fid,yy,d in SE.get(r['coll_'],[]) if r['coll_'] else []:
        if fid==r['f']: continue
        wt=math.exp(-abs(y-yy)/p['tau']) if p['tau'] else 1.0
        num+=wt*d;den+=wt
    f.append(max(-p['cap'],min(p['cap'],num/(den+p['ks']))))
    return f
def fit(tr,p,cols):
    st=stats(tr);A=np.array([feats(r,st,p,True) for r in tr])[:,cols];y=np.array([float(r['a']) for r in tr])
    L=p['lam']*np.eye(A.shape[1]);L[0,0]=0
    w=np.linalg.solve(A.T@A+L,A.T@y)
    return lambda rs: np.array([feats(r,st,p,False) for r in rs])[:,cols]@w, w
NF=12+7+1
NM=['1','tmdb','tmdb_shr','tmdb_shr2','logvotes','year','runtime','pre1985','bw','musical','nonEN','anim','genre','director','actor','country','lang','decade','keyword','series']
SETS={'old':[0,1,4,5,6,12,13,14,15,16,17,19],
 'shr':[0,2,4,5,6,12,13,14,15,16,17,19],
 'shr2':[0,2,3,4,5,6,12,13,14,15,16,17,19],
 'shr_kw':[0,2,3,4,5,6,12,13,14,15,16,17,18,19],
 'shr_flags':[0,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,19],
 'all':list(range(NF)),
 'both_all':list(range(NF))}
BASE={'lam':3,'k':5,'m':0,'prior':6.3,'tau':0,'cap':9,'ks':5}
def cv(p,fs,seeds=(1,2),nf=10):
    y=np.array([float(r['a']) for r in train]);P=[]
    for sd in seeds:
        idx=np.random.default_rng(sd).permutation(len(train));pred=np.empty(len(train))
        for i in range(nf):
            te=idx[i::nf];tes=set(te.tolist())
            f,_=fit([train[j] for j in range(len(train)) if j not in tes],p,SETS[fs])
            pred[te]=f([train[j] for j in te])
        P.append(pred)
    return np.mean([[np.abs(p_-y).mean(),spearman(p_,y),pairacc(p_,y)] for p_ in P],0),P[0]
