# Scenario checks for sign-in and user-management rules. Run against a TEST copy only:
#   python3 server/test/security.py   (server on localhost:8090, admin password test1234)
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
def ok(label,cond,extra=''): print(('ok  ' if cond else 'FAIL'),label,extra if not cond else '')
s,r=call('POST','/api/admin/login',{'username':'admin','password':'test1234'}); A=r['token']
s,html=call('GET','/marketing',raw=True); ok('marketing page is the app', 'not set up yet' not in html)
# create a plain admin + operator
for u in ('zzadm','zzop','zzsup'): call('DELETE','/api/admin/users/'+u,tok=A)
s,r=call('POST','/api/admin/users',{'username':'zzadm','password':'secret12','role':'admin','all':True},A); ok('create admin',s==200,r)
s,r=call('POST','/api/admin/users',{'username':'zzop','password':'abc','role':'operator','all':True},A); ok('short password refused',s==400,r)
s,r=call('POST','/api/admin/users',{'username':'zzsup','password':'secret12','role':'admin','all':True,'super':True},A); ok('create super',s==200,r)
s,r=call('POST','/api/admin/login',{'username':'zzadm','password':'secret12'}); P=r['token']
# plain admin cannot touch super
s,r=call('PATCH','/api/admin/users/zzsup',{'password':'hacked12'},P); ok('admin cannot reset super pw',s==403,r)
# super demotes zzsup -> flag cleared
s,r=call('PATCH','/api/admin/users/zzsup',{'role':'operator'},A); ok('demote super',s==200,r)
u=[x for x in r['users'] if x['username']=='zzsup'][0]; ok('flag cleared on demotion', not u['super'] and not u['guarded'],u)
s,r=call('PATCH','/api/admin/users/zzsup',{'role':'admin'},P); ok('plain admin re-promotes',s==200,r)
u=[x for x in r['users'] if x['username']=='zzsup'][0]; ok('re-promoted is NOT super', not u['super'],u)
# half-applied: bad display + role change
s,r=call('PATCH','/api/admin/users/zzsup',{'role':'operator','forms':[]},A); ok('refused patch',s==400,r)
s,r=call('GET','/api/admin/users',tok=A); u=[x for x in r['users'] if x['username']=='zzsup'][0]; ok('nothing half applied',u['role']=='admin',u)
# dashboard key revocation
s,r=call('POST','/exec',{'action':'login','username':'zzadm','password':'secret12'}); key=r.get('key'); ok('dash login',bool(key),r)
s,r=call('POST','/api/sso',{'want':'forms','key':key}); ok('sso from dash key works',r.get('ok'),r)
s,r=call('PATCH','/api/admin/users/zzadm',{'password':'newsecret1'},A); ok('reset password',s==200,r)
s,r=call('POST','/api/sso',{'want':'forms','key':key}); ok('old dash key no longer signs in',not r.get('ok'),r)
s,r=call('GET','/exec?api=snapshot&s='+key); ok('old dash key refused by dashboard', isinstance(r,dict) and r.get('auth'),str(r)[:120])
s,r=call('GET','/api/admin/me',tok=P); ok('old admin session ended',s==401,r)
s,r=call('POST','/exec',{'action':'login','username':'zzadm','password':'newsecret1'}); key2=r.get('key'); ok('new dash login',bool(key2),r)
s,r=call('POST','/api/sso',{'want':'forms','key':key2}); ok('new dash key works',r.get('ok'),r)
for u in ('zzadm','zzsup'): call('DELETE','/api/admin/users/'+u,tok=A)
s,r=call('POST','/api/sso',{'want':'forms','key':key2}); ok('deleted user key dead',not r.get('ok'),r)
# marketing array-token bypass check: just ensure call path works
s,r=call('POST','/marketing/api/run/boot',[['x.y.z']]); ok('array token handled',r.get('ok') is False,r)
s,r=call('POST','/marketing/api/run/login',['fieldnew','pass1234']); ok('marketing own login',r.get('ok'),str(r)[:150])
print('---')
s,r=call('POST','/api/admin/users',{'username':'zzadm','password':'secret12','role':'admin','all':True},A); print(s, str(r)[:80])
s,r=call('POST','/exec',{'action':'login','username':'zzadm','password':'secret12'}); key=r.get('key')
s,r=call('DELETE','/api/admin/users/zzadm',tok=A); print('delete',s,str(r)[:100])
s,r=call('POST','/api/sso',{'want':'forms','key':key}); print('sso after delete',r)
