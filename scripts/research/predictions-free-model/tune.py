exec(open('model.py').read())
log=[]
def ev(p,fs):
    m,_=cv(p,fs);log.append((m.tolist(),dict(p),fs));return m
base=dict(BASE);print('old-as-is',ev(base,'old').round(4),flush=True)
best=(ev(base,'old')[2],base,'old')
for fs in SETS:
    for m,prior in [(50,6.3),(200,6.3),(200,5.8),(500,6.0)]:
        p=dict(BASE,m=m,prior=prior);r=ev(p,fs)
        if r[2]>best[0]: best=(r[2],p,fs)
    print(fs,'best so far',round(best[0],4),best[2],best[1],flush=True)
p,fs=best[1],best[2]
for it in range(2):
    for name,vals in [('lam',[1,10,30]),('k',[2,10,20]),('m',[0,20,100,300,1000]),('prior',[5.5,6.0,6.5]),('tau',[5,10,20,40]),('cap',[.1,.2,.35,.6]),('ks',[1,2,10,20])]:
        for v in vals:
            q=dict(p,**{name:v});r=ev(q,fs)
            if r[2]>best[0]+1e-4: best=(r[2],q,fs);p=q
        print(it,name,round(best[0],4),p,flush=True)
json.dump({'p':best[1],'fs':best[2]},open('best.json','w'))
m,_=cv(best[1],best[2],seeds=(11,12,13));m0,_=cv(BASE,'old',seeds=(11,12,13))
print('fresh seeds new',m.round(4),'old',m0.round(4))
# franchise ablation
for lab,q in [('no cap/decay',dict(best[1],tau=0,cap=9,ks=5)),('no franchise',dict(best[1],cap=0))]:
    print(lab,cv(q,best[2],seeds=(11,12,13))[0].round(4))
