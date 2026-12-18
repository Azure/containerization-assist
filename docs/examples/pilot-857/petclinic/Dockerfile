FROM eclipse-temurin:17-jdk-noble@sha256:5f91a9572227f2c3a4bc660386ca2c07eb2d280eec1d5f395fa08f4d18c9712e AS build
WORKDIR /src
COPY .mvn .mvn
COPY mvnw pom.xml ./
COPY src src
RUN ./mvnw --batch-mode --no-transfer-progress -DskipTests package

FROM tomcat:11.0-jre21-temurin-noble@sha256:43015c01cf2689d32821d53287b88838212d7f0c15f6c504a8090a6e77247fd6
LABEL com.azure.containerizationassist.version="1.6.0"
COPY --from=build /src/target/petclinic/ /usr/local/tomcat/webapps/ROOT/
RUN chown -R 10001:10001 logs temp work
USER 10001:10001
EXPOSE 8080
CMD ["catalina.sh", "run"]
