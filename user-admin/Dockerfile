FROM python:3.12-alpine
WORKDIR /app
COPY app.py ./
COPY static ./static
ENV PYTHONUNBUFFERED=1
EXPOSE 9999
CMD ["python", "app.py"]
