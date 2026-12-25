# syntax=docker/dockerfile:1
FROM python:3.11-slim-bookworm@sha256:239247b4474bd06f64928957080b8b3f0e6b889288c1d1c9cbe77ad489628254

# Spark 3.5 runs on Java 17, which is what Debian 12 has.
RUN apt-get update \
    && apt-get install -y --no-install-recommends openjdk-17-jre-headless procps \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt /tmp/requirements.txt
RUN pip install --no-cache-dir --require-hashes --no-build-isolation -r /tmp/requirements.txt && rm /tmp/requirements.txt

ENV SPARK_JARS=/usr/local/lib/python3.11/site-packages/pyspark/jars
ADD --chmod=644 --checksum=sha256:c562d482dcd16b666e808b755469fbc4b2604284b41622c9d87e2c02b7cc6c5f \
    https://repo1.maven.org/maven2/org/apache/iceberg/iceberg-spark-runtime-3.5_2.12/1.10.2/iceberg-spark-runtime-3.5_2.12-1.10.2.jar $SPARK_JARS/
# The S3 client the catalog's file access needs.
ADD --chmod=644 --checksum=sha256:a2395ab49bf87e971e5588db644194ac18e9c0e0b44a7ad5a422a97648a38415 \
    https://repo1.maven.org/maven2/org/apache/iceberg/iceberg-aws-bundle/1.10.2/iceberg-aws-bundle-1.10.2.jar $SPARK_JARS/

RUN useradd --system --uid 10001 --create-home warehouse
WORKDIR /app
COPY warehouse.py server.py ./
USER 10001
ENV PYTHONUNBUFFERED=1
EXPOSE 8080
ENTRYPOINT ["python", "server.py"]
