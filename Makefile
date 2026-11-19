.PHONY: run migrate makemigrations app shell collectstatic


run:
	uv run python manage.py runserver

migrate:
	uv run python manage.py migrate

makemigrations:
	uv run python manage.py makemigrations

app:
	uv run python manage.py startapp $(name)

shell:
	uv run python manage.py shell

collectstatic:
	uv run python manage.py collectstatic


