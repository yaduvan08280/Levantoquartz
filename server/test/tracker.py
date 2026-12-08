# Scenario checks for the Container Tracker: page, sign-in, central user management.
# Run once against a fresh TEST copy with the tracker workbook imported (it changes accounts):
#   python3 server/test/tracker.py   (server on localhost:8090, admin password test1234)
import json,urllib.request
B='http://localhost:8090'
def call(method,path,body=None,tok=None,raw=False):
    h={'content-type':'application/json'} if body is not None else {}
    if tok: h['authorization']='Bearer '+tok
    req=urllib.request.Request(B+path,data=None if body is None else json.dumps(body).encode(),method=method,headers=h)
    try:
        r=urllib.request.urlopen(req); t=r.read().decode(); return r.status,(t if raw else json.loads(t))
    except urllib.error.HTTPError as e:
        t=e.read().decode()
        try: return e.code,json.loads(t)
        except: return e.code,t
def ok(label,cond,extra=''): print(('ok  ' if cond else 'FAIL'),label,str(extra)[:300] if not cond else '')
def run(fn,args): return call('POST','/tracker/api/run/'+fn,args)[1]
s,r=call('POST','/api/admin/login',{'username':'admin','password':'test1234'}); A=r['token']
s,html=call('GET','/tracker?c=CT000013',raw=True); ok('tracker page served', 'Container Tracker' in html and "DEEP = 'CT000013'" in html and '__levApp' in html and 'lev-shell.js' in html, html[:200])
s,r=call('GET','/api/admin/users',tok=A); ok('users list has tracker', r.get('tracker',{}).get('ready') and len(r['tracker']['steps'])>5, r.get('tracker'))
print('     steps:', [x[1] for x in r['tracker']['steps']][:14])
me=[u for u in r['users'] if u['username']=='admin'][0]; ok('admin has separate tracker account', me['trk'] and not me['trk']['linked'], me.get('trk'))
only=[u['username'] for u in r['users'] if not u['prod'] and u['trk']]; print('     tracker-only people:', only)
# unlinked: production password must NOT open tracker
r=run('login',['admin','test1234']); ok('unjoined: production password refused', not r.get('ok'), r)
# blocked in-app user management
r=run('saveUserAdmin',['x',{}]); ok('in-app user editing blocked', not r.get('ok') and 'admin panel' in r.get('error',''), r)
# join admin
s,r=call('PATCH','/api/admin/users/admin',{'trk':{'access':True,'role':'admin','link':True}},A); ok('join admin', s==200, r)
r=run('login',['admin','test1234']); ok('joined: one password works', r.get('ok') and r['result'].get('token'), r); T=r['result']['token'] if r.get('ok') else ''
b=r['result']['boot'] if r.get('ok') else {}; print('     boot: me=%s role=%s containers=%s users=%s'%(b.get('me',{}).get('username'),b.get('me',{}).get('role'),len(b.get('containers',[])),len(b.get('users',[]))))
r=run('adminData',[T]); ok('adminData', r.get('ok'), r)
r=run('sync',[T,0]); ok('sync', r.get('ok'), r)
s,r=call('POST','/api/apps',{'token':A}); ok('apps include trk', 'trk' in r.get('apps',[]), r)
s,r=call('POST','/api/sso',{'want':'trk','token':A}); ok('sso to tracker', r.get('ok') and r.get('value'), r)
s,r=call('POST','/api/sso',{'want':'forms','trk':T}); ok('sso from tracker', r.get('ok'), r)
# give aakash (operator) access with two steps
s,r=call('PATCH','/api/admin/users/aakash',{'trk':{'access':True,'role':'user','steps':['S1','S2','BOGUS'],'mobile':'9000000001'}},A); ok('give operator access', s==200, r)
u=[x for x in r['users'] if x['username']=='aakash'][0]; ok('steps saved (bogus dropped)', u['trk'] and u['trk']['steps']==['S1','S2'] and u['trk']['linked'], u.get('trk'))
r=run('login',['aakash','test1234']); ok('operator signs in with own production password', r.get('ok'), r); T2=r['result']['token'] if r.get('ok') else ''
r=run('adminData',[T2]); ok('non-admin refused admin data', not r.get('ok'), r)
# remove access
s,r=call('PATCH','/api/admin/users/aakash',{'trk':{'access':False}},A); ok('remove access', s==200, r)
r=run('sync',[T2,0]); ok('old sign-in dead after removal', not r.get('ok'), r)
s,r=call('POST','/api/apps',{'token':call('POST','/api/run/api_login',['aakash','test1234'])[1]['result']['token']}); ok('apps for operator exclude trk', 'trk' not in r.get('apps',[]), r)
# tracker-only person keeps own password; admin can set it
if only:
    s,r=call('PATCH','/api/admin/users/'+only[0],{'password':'secret12'},A); ok('set password of tracker-only '+only[0], s==200, r)
    r=run('login',[only[0],'secret12']); ok('tracker-only signs in', r.get('ok'), r)
    s,r=call('POST','/api/apps',{'trk':r['result']['token']}); ok('tracker-only sees only tracker', r.get('apps')==['trk'], r)
# new person: tracker only
call('DELETE','/api/admin/users/zztrk',tok=A)
s,r=call('POST','/api/admin/users',{'username':'zztrk','password':'secret12','prod':False,'trk':{'access':True,'role':'pc','steps':['S3']}},A); ok('create tracker-only person', s==200, r)
r=run('login',['zztrk','secret12']); ok('new tracker-only signs in', r.get('ok'), r)
s,r=call('DELETE','/api/admin/users/zztrk',tok=A); ok('remove tracker-only', s==200, r)
r=run('login',['zztrk','secret12']); ok('removed cannot sign in', not r.get('ok'), r)
# password reset signs tracker out
s,r=call('PATCH','/api/admin/users/aakash',{'trk':{'access':True,'role':'user','steps':['S1']}},A)
T3=run('login',['aakash','test1234'])['result']['token']
s,r=call('PATCH','/api/admin/users/aakash',{'password':'test12345'},A); r=run('sync',[T3,0]); ok('password reset ends tracker sign-in', not r.get('ok'), r)
call('PATCH','/api/admin/users/aakash',{'password':'test1234','trk':{'access':False}},A)
