# Mettre le pilote en ligne

Le pilote, ce sont de **vrais cabinets et de vrais patients** : e-mails réellement envoyés, vrais codes de connexion, aucune donnée de démonstration, sauvegarde chaque nuit. Un seul script installe tout sur un serveur neuf : `infra/scripts/pilot-quickstart.sh` (mode production, ADR-020).

À ne pas confondre avec la démo (`demo-en-ligne.md`) : données fictives et code `000000` pour tout le monde, elle ne doit jamais recevoir de vraies données.

## 0. À préparer (30 minutes, une seule fois)
1. **Un compte Brevo** (envoi des e-mails : codes de connexion, confirmations, rappels). Sur brevo.com :
   - *Senders, Domains & Dedicated IPs* > *Senders* : ajoutez l’adresse d’envoi (par exemple `rendez-vous@twabibu.km`) et validez-la depuis le lien reçu ;
   - *SMTP & API* > *API keys* : créez une clé et copiez-la (elle commence par `xkeysib-`).
   L’offre gratuite a une limite d’envois par jour : vérifiez-la sur le site de Brevo, elle suffit pour quelques cabinets.
2. **L’adresse e-mail du premier administrateur** du back-office (la vôtre) : elle ne doit pas servir de compte patient ou soignant.
3. **Une application d’authentification** sur votre téléphone (Google Authenticator, Microsoft Authenticator ou Aegis) : le back-office la demande à la première connexion.
4. **Facultatif mais conseillé : le nom de domaine** (`twabibu.km`). Sans lui, le pilote répond sur une adresse gratuite `https://<ip-avec-tirets>.sslip.io`, et l’on peut passer au vrai domaine ensuite.

## 1. Créer le serveur (5 minutes)
Console Hetzner Cloud > *Add server* : emplacement dans l’Union européenne, image **Ubuntu 24.04**, type **CX23** (environ 6 € par mois ; CX33 si plus de dix cabinets), **IPv4 publique** cochée, votre clé SSH si vous en avez une.

Dans le champ **Cloud config**, collez ceci en remplaçant les quatre valeurs entre `<…>` (gardez les guillemets) :

```yaml
#cloud-config
runcmd:
  - curl -fsSL https://raw.githubusercontent.com/Soudaysse-ia/twabibu/v0.1.0/infra/scripts/pilot-quickstart.sh -o /root/pilot-quickstart.sh
  - BREVO_API_KEY='<clé Brevo xkeysib-…>' EMAIL_FROM='Twabibu <<adresse validée dans Brevo>>' ADMIN_EMAIL='<votre e-mail>' PILOT_DOMAIN='<twabibu.km, ou retirez ce réglage>' bash /root/pilot-quickstart.sh > /var/log/twabibu-pilot.log 2>&1
```

Sans nom de domaine, retirez simplement `PILOT_DOMAIN='…'`. Cliquez sur *Create & Buy now* et notez l’**adresse IPv4** (par exemple `203.0.113.5`).

**Avec un nom de domaine**, créez tout de suite chez votre registraire (ou dans Cloudflare, en « DNS only », nuage gris) deux enregistrements `A` vers cette adresse : `twabibu.km` et `admin.twabibu.km`. Le certificat HTTPS est obtenu dès qu’ils pointent vers le serveur.

## 2. Attendre (environ 10 minutes)
Le script vérifie d’abord les réglages (il s’arrête sans rien installer s’il en manque un), puis : mises à jour, Docker, pare-feu (ports 22, 80 et 443), secrets tirés au hasard sur le serveur, images de la version `v0.1.0`, base de données, référentiels (îles, localités, spécialités, jours fériés, médicaments), compte administrateur, certificat HTTPS, sauvegarde chaque nuit, surveillance toutes les 5 minutes.

Rien ne s’affiche après 15 minutes ? `ssh root@<IP>` (ou console web Hetzner > *Console*), puis `tail -50 /var/log/twabibu-pilot.log`.

## 3. Ouvrir le pilote
- **Site** : `https://twabibu.km`, ou `https://203-0-113-5.sslip.io` sans domaine (points de l’IP remplacés par des tirets).
- **Back-office** : `https://admin.twabibu.km` (ou `https://admin.203-0-113-5.sslip.io`). Connexion avec votre e-mail : un code arrive par e-mail, puis scannez le QR code avec l’application d’authentification.

## 4. Les trois choses à faire le jour même
1. **Copier les secrets** dans votre gestionnaire de mots de passe : `ssh root@<IP> cat /srv/twabibu/.env`. Surtout `ENCRYPTION_KEY` : sans elle, les notes médicales sont illisibles après une restauration.
2. **Authentifier le domaine d’envoi dans Brevo** (*Senders, Domains* > *Domains* : enregistrements SPF et DKIM à ajouter au DNS). Sinon, les codes de connexion arrivent en courrier indésirable.
3. **Sauvegardes hors du serveur et alertes** : §8 et §9 de `mise-en-production-hetzner.md` (Storage Box Hetzner, application ntfy sur le téléphone).

## 5. Faire entrer les cabinets pilotes
1. Chaque soignant s’inscrit sur `https://<site>/pro/inscription` (e-mail, code, spécialité, numéro d’autorisation d’exercer, cabinet).
2. Vous vérifiez son dossier dans le back-office, file **Vérification** (liste de contrôle, appel de confirmation) et validez : son profil devient public, il reçoit un e-mail.
3. Sur son accueil Twabibu Pro, la carte « Votre cabinet est prêt à X % » le guide : adresse et repère, horaires, motifs et tarifs, plages réservables en ligne, présentation.
4. Il invite sa secrétaire depuis *Réglages* > *Gérer l’équipe*.
Les pharmacies pilotes s’inscrivent par l’équipe Twabibu (back-office, *Pharmacies*).

## Variante : serveur créé par quelqu’un d’autre que vous
Si le serveur est créé pour vous (par un collègue, ou par Claude avec un jeton de l’API Hetzner), la clé Brevo ne doit passer par personne : l’installation se fait avec `EMAIL_LATER=1`, sans clé, et aucun e-mail ne part. Vous la saisissez vous-même ensuite, une seule fois : console Hetzner > votre serveur > *Console* (connexion `root`), puis
```bash
bash /srv/twabibu/scripts/set-email-key.sh 'Twabibu <adresse validée dans Brevo>'
```
La clé ne s’affiche pas pendant la saisie et n’est écrite que dans `/srv/twabibu/.env` (lisible du seul utilisateur `deploy`). Même commande pour changer de clé plus tard.

## Mettre à jour
Quand une nouvelle version est publiée (par exemple `v0.1.1`), en `root` sur le serveur :
```bash
TWABIBU_VERSION=v0.1.1 ADMIN_EMAIL=<votre e-mail> bash /srv/twabibu/scripts/pilot-quickstart.sh
```
Le `.env` est gardé ; une sauvegarde est faite avant les migrations ; si la nouvelle version ne démarre pas, l’ancienne repart (`deploy.sh`). Pour automatiser les mises à jour depuis GitHub, suivre `mise-en-production-hetzner.md` §3 et §6.

## Ce que le pilote ne fait pas encore
- SMS réels : désactivés (`SMS_PROVIDER=fake`) tant qu’aucun fournisseur n’est choisi ; seuls les patients inscrits par le cabinet **sans e-mail** sont concernés.
- Dépôt des pièces justificatives par le soignant : la vérification se fait par la liste de contrôle et l’appel téléphonique.
- Les textes juridiques sont des brouillons « à compléter » : à faire valider avant d’ouvrir au public (`ALLOW_INDEXING` reste à `false`).
