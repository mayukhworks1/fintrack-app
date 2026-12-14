FROM python:3.11-slim

# LibreOffice (no GUI extras) turns uploaded PowerPoint/Word files into PDF
# for the in-app slide player; the fonts cover common deck typefaces and ₹.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libreoffice-impress libreoffice-writer curl ca-certificates \
 && for p in fonts-dejavu-core fonts-liberation2 fonts-noto-core fonts-crosextra-carlito fonts-crosextra-caladea fontconfig; do \
      apt-get install -y --no-install-recommends "$p" || true; \
    done \
 && rm -rf /var/lib/apt/lists/*

RUN mkdir -p /usr/share/fonts/truetype/google && cd /usr/share/fonts/truetype/google \
 && for f in "spacegrotesk/SpaceGrotesk%5Bwght%5D.ttf" "inter/Inter%5Bopsz,wght%5D.ttf" \
             "dmsans/DMSans%5Bopsz,wght%5D.ttf" "manrope/Manrope%5Bwght%5D.ttf" \
             "plusjakartasans/PlusJakartaSans%5Bwght%5D.ttf" "outfit/Outfit%5Bwght%5D.ttf" \
             "poppins/Poppins-Regular.ttf" "poppins/Poppins-SemiBold.ttf" "poppins/Poppins-Bold.ttf" \
             "montserrat/Montserrat%5Bwght%5D.ttf" "worksans/WorkSans%5Bwght%5D.ttf"; do \
      curl -fsSL -o "$(basename "$f" | sed 's/%5B.*%5D//; s/\.ttf$//').ttf" "https://raw.githubusercontent.com/google/fonts/main/ofl/$f" || true; \
    done \
 && fc-cache -f >/dev/null 2>&1 || true

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

EXPOSE 7860

CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "7860"]
