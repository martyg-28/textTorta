FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app.py worker.py index.html ./
RUN useradd -m appuser && mkdir /data && chown appuser /data
USER appuser
ENV DB_PATH=/data/texttorta.sqlite3
EXPOSE 8000
CMD ["uvicorn","app:app","--host","0.0.0.0","--port","8000"]
