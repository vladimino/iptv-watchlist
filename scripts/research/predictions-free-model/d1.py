import json,os,urllib.request
def d1(sql):
    assert sql.lstrip().lower().startswith(('select','with'))
    req=urllib.request.Request(f"https://api.cloudflare.com/client/v4/accounts/{os.environ['D1_BACKFILL_ACCOUNT_ID']}/d1/database/3fba0e0a-44e9-4a3a-a7ba-edaee6bcafcb/query",json.dumps({'sql':sql}).encode(),{'Authorization':'Bearer '+os.environ['D1_BACKFILL_API_TOKEN'],'Content-Type':'application/json'})
    return json.load(urllib.request.urlopen(req,timeout=90))['result'][0]['results']
