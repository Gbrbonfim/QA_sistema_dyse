# Uso: python3 scripts/gerar-fila.py  (precisa de: pip install playwright && playwright install chromium)
# Recria atividades/praticas/audio/fila.json igual ao scripts/gerar-audios.ps1 -Fila
import json, re, glob, os, sys
from playwright.sync_api import sync_playwright
ROOT=sys.argv[1] if len(sys.argv)>1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
prat=ROOT+'/atividades/praticas'
parts=['<!DOCTYPE html><html><head><meta charset="utf-8"></head><body><pre id="o"></pre>']
for f in ('catalogo.js','praticas.js'):
    parts.append('<script>'+open(f'{prat}/{f}',encoding='utf-8').read()+'</script>')
parts.append('<script>window.__L=[];DysePratica.iniciar=function(c){window.__L.push.apply(window.__L, DysePratica._audios(c));};</script>')
arqs=sorted(glob.glob(prat+'/**/atividade_*.html',recursive=True))
for a in arqs:
    h=open(a,encoding='utf-8').read()
    m=re.findall(r'(?s)<script>\r?\n(.*?)</script>',h)
    if m: parts.append('<script>(function(){'+m[-1]+'})();</script>')
parts.append('</body></html>')
tmp='/tmp/lista_fila.html'; open(tmp,'w',encoding='utf-8').write(''.join(parts))
with sync_playwright() as p:
    b=p.chromium.launch(**({"executable_path":"/usr/bin/google-chrome"} if os.path.exists("/usr/bin/google-chrome") else {})); pg=b.new_page()
    pg.route('**/*', lambda r: r.continue_() if r.request.url.startswith('file:') else r.abort())
    pg.goto('file://'+tmp); pg.wait_for_timeout(1500)
    L=pg.evaluate('window.__L'); b.close()
uni={}
for x in L:
    if x.get('texto') and x['chave'] not in uni: uni[x['chave']]=x
itens=[{'t':x['texto'],'v':x['voz'],'c':x['chave']} for x in sorted(uni.values(),key=lambda x:x['chave'])]
js=json.dumps(itens,ensure_ascii=False,separators=(',',':')).replace("'",'\\u0027').replace('&','\\u0026')
old=json.load(open(prat+'/audio/fila.json',encoding='utf-8-sig'))
oldk={o['c'] for o in old}; newk={o['c'] for o in itens}
print('atividades',len(arqs),'frases',len(itens),'novas',len(newk-oldk),'removidas',len(oldk-newk))
open(prat+'/audio/fila.json','w',encoding='utf-8').write(js)
