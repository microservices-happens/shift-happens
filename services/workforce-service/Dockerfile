# syntax=docker/dockerfile:1
FROM maven:3.9-eclipse-temurin-21 AS build
# Maven 3.9 uses the native resolver. Back off when Maven Central rate-limits a cold build.
ENV MAVEN_OPTS="-Daether.connector.http.retryHandler.count=5 -Daether.connector.http.retryHandler.interval=10000"
WORKDIR /src
COPY pom.xml .
# Tests run in CI (ci.yml), not in the image build.
# Maven Central answers 429 to shared CI runner IPs; retry with backoff instead of failing.
RUN --mount=type=cache,target=/root/.m2 \
    ok=0; for attempt in 1 2 3; do \
        if mvn -B -q -U -DskipTests dependency:go-offline; then ok=1; break; fi; \
        echo "maven attempt ${attempt} failed (a transient Maven Central 429 is likely); retrying" >&2; \
        sleep $((attempt * 20)); \
    done; [ "$ok" = 1 ]
COPY src ./src
# The contract lives outside this build context: pass it with `--build-context contracts=contracts`
# (repo root). Maven copies it onto the classpath for Swagger UI.
COPY --from=contracts openapi/workforce.yaml /contracts/openapi/workforce.yaml
# Maven Central answers 429 to shared CI runner IPs; retry with backoff instead of failing.
RUN --mount=type=cache,target=/root/.m2 \
    ok=0; for attempt in 1 2 3; do \
        if mvn -B -q -U -DskipTests -Dcontracts.openapi.dir=/contracts/openapi package; then ok=1; break; fi; \
        echo "maven attempt ${attempt} failed (a transient Maven Central 429 is likely); retrying" >&2; \
        sleep $((attempt * 20)); \
    done; [ "$ok" = 1 ]

FROM eclipse-temurin:21-jre
# curl is used by the Compose healthcheck (GET /health).
RUN apt-get update && apt-get install -y --no-install-recommends curl && rm -rf /var/lib/apt/lists/*
# Pin the agent so local builds remain reproducible across all Java services.
ARG OTEL_JAVA_AGENT_VERSION=2.33.1
RUN curl --fail --location --silent --show-error --retry 3 \
      "https://github.com/open-telemetry/opentelemetry-java-instrumentation/releases/download/v${OTEL_JAVA_AGENT_VERSION}/opentelemetry-javaagent.jar" \
      --output /otel-javaagent.jar
RUN useradd --system --uid 10001 app
USER app
WORKDIR /app
COPY --from=build /src/target/*.jar app.jar
EXPOSE 8080
ENTRYPOINT ["java", "-javaagent:/otel-javaagent.jar", "-XX:MaxRAMPercentage=75", "-jar", "app.jar"]
