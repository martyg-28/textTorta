"""Market sizing only: directory returns counts, never individual contact records."""
import json, math
from urllib.parse import urlencode
from urllib.request import Request, urlopen
CATEGORIES={'Barbers and salons':('shop','hairdresser|beauty'),'Auto repair':('shop','car_repair'),'Plumbers':('craft','plumber'),'Electricians':('craft','electrician'),'Landscaping':('craft','gardener|landscaper'),'Cleaning':('craft','cleaning'),'Real estate':('office','estate_agent'),'Fitness':('leisure','fitness_centre'),'Restaurants':('amenity','restaurant|cafe'),'Consulting':('office','consulting')}
def query_for(category,lat,lon,radius):
    if category not in CATEGORIES or not all(math.isfinite(x) for x in (lat,lon,radius)) or not(-90<=lat<=90 and -180<=lon<=180 and 100<=radius<=5000): raise ValueError('Invalid category or location')
    key,values=CATEGORIES[category]
    return f'[out:json][timeout:20];nwr(around:{int(radius)},{lat:.6f},{lon:.6f})["{key}"~"^({values})$"]["name"][!"brand"];out count;'
def count_market(category,lat,lon,radius):
    q=query_for(category,lat,lon,radius)
    req=Request('https://overpass-api.de/api/interpreter',data=urlencode({'data':q}).encode(),headers={'User-Agent':'TextTortaResearchPilot/0.5','Accept':'application/json'})
    with urlopen(req,timeout=25) as r: data=json.loads(r.read(200_000))
    if data.get('remark'): raise ValueError('Incomplete upstream response')
    result=data['elements'][0]
    if result['type']!='count': raise ValueError('Unexpected upstream response')
    return int(result['tags']['total'])
