FROM python:3.12-slim
WORKDIR /app
COPY index.html style.css app.js local-db.js server.py /app/
COPY vendor /app/vendor
USER 65532:65532
EXPOSE 8080
CMD ["python", "-u", "/app/server.py"]
