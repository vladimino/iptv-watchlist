import json,sys,os
sys.path.insert(0,os.path.dirname(os.path.abspath(__file__)))
from d1 import d1
rows=d1("""select p.film_id f, p.value a, p.effective_on rated_on, p.observed_at obs, f.original_title t, m.year y, m.runtime rt, m.genres_json g,
 length(coalesce(m.synopsis,'')) syn,
 (select value from film_external_id e where e.film_id=p.film_id and e.scheme='tmdb' and e.conflicting=0 and e.trusted=1 limit 1) x,
 (select group_concat(country_code) from (select country_code from film_production_country c where c.film_id=p.film_id order by position)) cc,
 (select count(*) from film_person_credit c where c.film_id=p.film_id and c.role='director') nd,
 (select count(*) from film_person_credit c where c.film_id=p.film_id and c.role='actor') na,
 (select collection_id from film_tmdb_collection c where c.film_id=p.film_id) coll,
 (select 1 from film_redirect r where r.from_id=p.film_id) redir,
 (select group_concat(value,' || ') from film_alias al where al.film_id=p.film_id) aliases
 from personal_fact p join film f on f.id=p.film_id left join film_metadata m on m.film_id=p.film_id where p.kind='rating' and p.value is not null""")
json.dump(rows,open('rated.json','w'),ensure_ascii=False)
print(len(rows))
