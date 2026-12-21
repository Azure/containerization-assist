# Archived Linux/x64 tooling: local compatibility experiment only.
FROM mcr.microsoft.com/dotnet/core/runtime-deps:2.1-stretch-slim@sha256:e19b00385030147e891c50fc5a2f70d69d279e04523b3aa309ef036b3b05f0b9 AS deps
ADD --checksum=sha256:ba975a88f53ed02ca529e48a2fda68b500d7699d6bb77647cd8bc2721059387a https://archive.debian.org/debian/pool/main/libu/libunwind/libunwind8_1.1-4.1_amd64.deb /libunwind.deb
RUN dpkg -i /libunwind.deb

FROM mcr.microsoft.com/dotnet/core/sdk:2.1-stretch@sha256:ae4daaaab45c6c6b0d2e36d93d8eed8ab255bdab9df02f08f3c39ba90ceb22a9 AS build
WORKDIR /src
COPY src src
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1
RUN dotnet publish src/Web/Web.csproj -c Release -o /out /p:PublishWithAspNetCoreTargetManifest=false

FROM deps AS runtime
LABEL com.azure.containerizationassist.version="1.6.0"
ADD https://dotnetcli.blob.core.windows.net/dotnet/Runtime/2.0.9/dotnet-runtime-2.0.9-linux-x64.tar.gz /runtime.tgz
RUN echo '2b49b24ef712fbfc056e0fda95ff18037b4ec938ca8bb41f4c336b6a50870e922f5093684ac92c4bb8e1155b03c36d132d7f90817793f31c9ade5267fff6629a  /runtime.tgz' | sha512sum -c - && mkdir /dotnet && tar xzf /runtime.tgz -C /dotnet
WORKDIR /app
COPY --from=build /out/ ./
ENV HOME=/tmp
USER 10001:10001
EXPOSE 5106
ENTRYPOINT ["/dotnet/dotnet", "Web.dll"]
